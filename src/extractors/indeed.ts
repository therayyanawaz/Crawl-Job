/**
 * src/extractors/indeed.ts
 *
 * Handles two page types for Indeed:
 *   INDEED_HUB    → /jobs?q=...      (search results list)
 *   INDEED_DETAIL → /viewjob?jk=...  (single posting)
 *
 * W20: every path returns a PageOutcome. A CAPTCHA, an empty result set and a
 * changed layout are different answers, and the hub keeps a detail URL only if
 * it is a real posting URL (`/viewjob` or `/rc/clk`), not a broad `/jobs/` hub.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import { IndeedSelectors, getIndeedStartOffset } from '../config/indeed.js';
import {
    classifyPageSignals,
    completedDetail,
    failedDetail,
    hubOutcome,
    readEvidence,
} from './outcome.js';
import type { DetailOutcome, HubOutcome } from './outcome.js';
import { readStructuredJob } from './structured.js';

const MAX_INDEED_PAGES = 10;
const INDEED_PAGE_SIZE = 10;

/** Indeed detail URLs carry a posting id; a bare /jobs/ path is a hub. */
export function isIndeedDetailUrl(rawUrl: string): boolean {
    try {
        const url = new URL(rawUrl);
        return /\/viewjob/.test(url.pathname) && url.searchParams.has('jk')
            ? true
            : /\/rc\/clk/.test(url.pathname) && url.searchParams.has('jk');
    } catch {
        return false;
    }
}

async function humanScroll(page: PlaywrightCrawlingContext['page']): Promise<void> {
    await page
        .evaluate(() => {
            const body = document.body as HTMLElement;
            const target = body.scrollHeight * (0.3 + Math.random() * 0.5);
            window.scrollTo({ top: target, behavior: 'instant' });
        })
        .catch(() => null);
    await page.waitForTimeout(600).catch(() => null);
}

export async function extractIndeedHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[Indeed-Hub] Processing: ${url}`);
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        log.warning(`[Indeed-Hub] blocked (${signals.blocked}): ${url}`);
        return hubOutcome('indeed', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const containerVisible = await page
        .waitForSelector(IndeedSelectors.hub.jobListContainer, { timeout: 15_000 })
        .catch(() => null);

    if (!containerVisible) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results for this query'
            : signals.error
              ? `page error: ${signals.error}`
              : 'job list container missing — layout changed or no results';
        log.warning(`[Indeed-Hub] ${kind}: ${reason}`);
        return hubOutcome('indeed', url, evidence, kind, { reason });
    }

    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => null);
    await humanScroll(page);

    const cards = await page.locator(IndeedSelectors.hub.jobCard).count().catch(() => 0);

    if (cards === 0) {
        const kind = signals.empty ? 'completed_empty' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results for this query'
            : 'cards container present but no cards — layout changed';
        log.warning(`[Indeed-Hub] ${kind}: ${reason}`);
        return hubOutcome('indeed', url, evidence, kind, { reason });
    }

    // Collect real detail URLs, skipping hub links and duplicates.
    const hrefs = await page
        .locator(IndeedSelectors.hub.jobLink)
        .evaluateAll((nodes) => nodes.map((node) => (node as HTMLAnchorElement).href ?? ''))
        .catch(() => [] as string[]);

    const detailUrls = [...new Set(hrefs.filter((href) => href && isIndeedDetailUrl(href)))];
    let enqueued = 0;

    if (detailUrls.length > 0) {
        const result = await enqueueLinks({ urls: detailUrls, label: 'INDEED_DETAIL' }).catch(() => null);
        enqueued = result?.processedRequests.length ?? 0;
    }

    const skipped = Math.max(0, cards - detailUrls.length);
    log.info(`[Indeed-Hub] ${cards} card(s), ${enqueued} detail URL(s) enqueued, ${skipped} skipped.`);

    // Pagination — the offset is computed, not read from an A/B-tested button.
    const currentStart = getIndeedStartOffset(url);
    const currentPage = Math.floor(currentStart / INDEED_PAGE_SIZE) + 1;
    const capReached = currentPage >= MAX_INDEED_PAGES;

    if (!capReached) {
        const nextStart = currentStart + INDEED_PAGE_SIZE;
        const nextUrl = new URL(url);
        nextUrl.searchParams.set('start', String(nextStart));
        await enqueueLinks({ urls: [nextUrl.toString()], label: 'INDEED_HUB' }).catch(() => null);
        log.info(`[Indeed-Hub] Next page enqueued (start=${nextStart}).`);
    } else {
        log.info(`[Indeed-Hub] Page cap (${MAX_INDEED_PAGES}) reached.`);
    }

    return hubOutcome('indeed', url, evidence, 'completed', {
        counts: { cards, enqueued, extracted: 0, skipped },
        capReached
    });
}

export async function extractIndeedDetail(context: PlaywrightCrawlingContext): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[Indeed-Detail] Extracting: ${url}`);
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        log.warning(`[Indeed-Detail] blocked (${signals.blocked}): ${url}`);
        return failedDetail('indeed', url, evidence, 'blocked', signals.blocked);
    }

    const structured = await readStructuredJob(page, 'indeed');
    if (structured) {
        log.info(`[Indeed-Detail] read from structured data: ${url}`);
        return completedDetail('indeed', url, { ...structured, source: 'indeed' }, evidence, 'json-ld');
    }

    const titleEl = await page
        .waitForSelector(IndeedSelectors.detail.title, { timeout: 12_000 })
        .catch(() => null);

    if (!titleEl) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed or removed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title selector missing — layout changed';
        log.warning(`[Indeed-Detail] ${kind}: ${reason}`);
        return failedDetail('indeed', url, evidence, kind, reason);
    }

    const showMoreBtn = page.locator('button[aria-label="Show more, visually"]').first();
    if (await showMoreBtn.isVisible().catch(() => false)) {
        await showMoreBtn.click().catch(() => null);
        await page.waitForTimeout(500).catch(() => null);
    }

    const title = (await page.locator(IndeedSelectors.detail.title).first().innerText().catch(() => '')).trim();
    const company = (await page.locator(IndeedSelectors.detail.company).first().innerText().catch(() => '')).trim();
    const location = (await page.locator(IndeedSelectors.detail.location).first().innerText().catch(() => '')).trim();
    const description = (await page.locator(IndeedSelectors.detail.description).first().innerText().catch(() => '')).trim();
    const postedDate = (await page.locator(IndeedSelectors.detail.postedDate).first().innerText().catch(() => '')).trim();
    const salary = (await page.locator(IndeedSelectors.detail.salary).first().innerText().catch(() => '')).trim();
    const jobType = (await page.locator(IndeedSelectors.detail.jobType).first().innerText().catch(() => '')).trim();

    if (!description) {
        log.warning(`[Indeed-Detail] drift: description selector empty for ${url}`);
        return failedDetail('indeed', url, evidence, 'drift', 'description selector empty — layout changed');
    }

    return completedDetail(
        'indeed',
        url,
        {
            url,
            title,
            company: company || 'Unknown Company',
            location: location || undefined,
            description,
            postedDate: postedDate || undefined,
            jobType: jobType || undefined,
            salary: salary || undefined,
            source: 'indeed',
            platformJobId: new URL(url).searchParams.get('jk') ?? undefined,
            sourceTier: 'headless',
        },
        evidence
    );
}
