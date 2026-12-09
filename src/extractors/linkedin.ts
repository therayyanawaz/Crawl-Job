/**
 * src/extractors/linkedin.ts
 *
 * Handles two page types for LinkedIn public job search:
 *   LINKEDIN_HUB    → /jobs/search/?keywords=...
 *   LINKEDIN_DETAIL → /jobs/view/<id>/
 *
 * W20: outcomes are explicit. An authwall is `blocked`, not "no jobs". A detail
 * page is read from structured data first. Hub cards keep a job id only when one
 * is present; a card without an id is counted as skipped.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import {
    LinkedInSelectors,
    extractLinkedInJobId,
    buildLinkedInDetailUrl,
} from '../config/linkedin.js';
import {
    classifyPageSignals,
    completedDetail,
    failedDetail,
    hubOutcome,
    readEvidence,
} from './outcome.js';
import type { DetailOutcome, HubOutcome } from './outcome.js';
import { readStructuredJob } from './structured.js';

const MAX_LINKEDIN_PAGES = 4;
const LINKEDIN_PAGE_SIZE = 25;

async function gentleScroll(page: PlaywrightCrawlingContext['page']): Promise<void> {
    await page
        .evaluate(() => window.scrollTo({ top: 600 + Math.random() * 400, behavior: 'instant' }))
        .catch(() => null);
    await page.waitForTimeout(400).catch(() => null);
}

/** /jobs/view/<id>/ and /jobs/collections/.../ are different pages. */
export function isLinkedInDetailUrl(rawUrl: string): boolean {
    try {
        return /\/jobs\/view\/\d+/.test(new URL(rawUrl).pathname);
    } catch {
        return false;
    }
}

export async function extractLinkedInHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[LinkedIn-Hub] Processing: ${url}`);
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        log.warning(`[LinkedIn-Hub] blocked (${signals.blocked}): ${url}`);
        return hubOutcome('linkedin', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const containerFound = await page
        .waitForSelector(LinkedInSelectors.hub.jobListContainer, { timeout: 15_000 })
        .catch(() => null);

    if (!containerFound) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the search returned no public results'
            : signals.error
              ? `page error: ${signals.error}`
              : 'card container missing — layout changed or login wall';
        log.warning(`[LinkedIn-Hub] ${kind}: ${reason}`);
        return hubOutcome('linkedin', url, evidence, kind, { reason });
    }

    await gentleScroll(page);

    const cardLocator = page.locator(LinkedInSelectors.hub.jobCard);
    const cards = await cardLocator.count().catch(() => 0);

    if (cards === 0) {
        const kind = signals.empty ? 'completed_empty' : 'drift';
        const reason = signals.empty
            ? 'the search returned no public results'
            : 'cards container present but no cards — layout changed';
        log.warning(`[LinkedIn-Hub] ${kind}: ${reason}`);
        return hubOutcome('linkedin', url, evidence, kind, { reason });
    }

    const detailUrls: string[] = [];
    let withoutId = 0;

    for (let index = 0; index < cards; index++) {
        const card = cardLocator.nth(index);

        let jobId: string | null = null;
        const urn = await card.getAttribute('data-entity-urn').catch(() => null);
        if (urn) jobId = extractLinkedInJobId(urn);

        if (!jobId) {
            const href = await card
                .locator(LinkedInSelectors.hub.jobCardLink)
                .first()
                .getAttribute('href')
                .catch(() => null);
            if (href) jobId = extractLinkedInJobId(href);
        }

        if (jobId) detailUrls.push(buildLinkedInDetailUrl(jobId));
        else withoutId += 1;
    }

    const uniqueUrls = [...new Set(detailUrls)];
    let enqueued = 0;
    if (uniqueUrls.length > 0) {
        const result = await enqueueLinks({ urls: uniqueUrls, label: 'LINKEDIN_DETAIL' }).catch(() => null);
        enqueued = result?.processedRequests.length ?? 0;
    }

    log.info(`[LinkedIn-Hub] ${cards} card(s), ${enqueued} detail URL(s), ${withoutId} without an id.`);

    let currentStart = 0;
    try {
        currentStart = Number(new URL(url).searchParams.get('start') ?? '0') || 0;
    } catch {
        /* malformed URL: treat as the first page */
    }

    const currentPage = Math.floor(currentStart / LINKEDIN_PAGE_SIZE) + 1;
    const capReached = currentPage >= MAX_LINKEDIN_PAGES;
    const wallVisible = await page
        .locator(LinkedInSelectors.hub.loginWall)
        .isVisible()
        .catch(() => false);

    if (!capReached && !wallVisible) {
        const nextUrl = new URL(url);
        nextUrl.searchParams.set('start', String(currentStart + LINKEDIN_PAGE_SIZE));
        await enqueueLinks({ urls: [nextUrl.toString()], label: 'LINKEDIN_HUB' }).catch(() => null);
    } else if (wallVisible) {
        log.info('[LinkedIn-Hub] Login wall visible — public results exhausted.');
    }

    return hubOutcome('linkedin', url, evidence, uniqueUrls.length > 0 ? 'completed' : 'partial', {
        reason:
            uniqueUrls.length === 0
                ? `${cards} card(s) found but none carried a job id`
                : withoutId > 0
                  ? `${withoutId} card(s) had no job id`
                  : undefined,
        counts: { cards, enqueued, extracted: 0, skipped: withoutId },
        capReached
    });
}

export async function extractLinkedInDetail(context: PlaywrightCrawlingContext): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[LinkedIn-Detail] Extracting: ${url}`);
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        log.warning(`[LinkedIn-Detail] blocked (${signals.blocked}): ${url}`);
        return failedDetail('linkedin', url, evidence, 'blocked', signals.blocked);
    }

    if (!isLinkedInDetailUrl(url)) {
        return failedDetail('linkedin', url, evidence, 'navigation', 'URL is not a job detail page');
    }

    const structured = await readStructuredJob(page, 'linkedin');
    if (structured) {
        log.info(`[LinkedIn-Detail] read from structured data: ${url}`);
        return completedDetail('linkedin', url, { ...structured, source: 'linkedin' }, evidence, 'json-ld');
    }

    const titleEl = await page
        .waitForSelector(LinkedInSelectors.detail.title, { timeout: 15_000 })
        .catch(() => null);

    if (!titleEl) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed or removed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title selector missing — layout changed or restricted';
        log.warning(`[LinkedIn-Detail] ${kind}: ${reason}`);
        return failedDetail('linkedin', url, evidence, kind, reason);
    }

    await gentleScroll(page);

    const showMoreBtn = page.locator('button[aria-label="Click to expand description"]').first();
    if (await showMoreBtn.isVisible().catch(() => false)) {
        await showMoreBtn.click().catch(() => null);
        await page.waitForTimeout(500).catch(() => null);
    }

    const title = (await page.locator(LinkedInSelectors.detail.title).first().innerText().catch(() => '')).trim();
    const company = (await page.locator(LinkedInSelectors.detail.company).first().innerText().catch(() => '')).trim();
    const location = (await page.locator(LinkedInSelectors.detail.location).first().innerText().catch(() => '')).trim();
    const description = (await page.locator(LinkedInSelectors.detail.description).first().innerText().catch(() => '')).trim();
    const postedDate = (await page.locator(LinkedInSelectors.detail.postedDate).first().innerText().catch(() => '')).trim();
    const jobType = (await page.locator(LinkedInSelectors.detail.jobType).first().innerText().catch(() => '')).trim();
    const seniority = (await page.locator(LinkedInSelectors.detail.seniority).first().innerText().catch(() => '')).trim();

    if (!description) {
        log.warning(`[LinkedIn-Detail] drift: description selector empty for ${url}`);
        return failedDetail('linkedin', url, evidence, 'drift', 'description selector empty — layout changed');
    }

    const jobId = /\/jobs\/view\/(\d+)/.exec(url)?.[1];

    return completedDetail(
        'linkedin',
        url,
        {
            url,
            title,
            company: company || 'Unknown Company',
            location: location || undefined,
            description,
            postedDate: postedDate || undefined,
            jobType: jobType || undefined,
            seniority: seniority || undefined,
            platformJobId: jobId,
            source: 'linkedin',
            sourceTier: 'headless',
        },
        evidence
    );
}
