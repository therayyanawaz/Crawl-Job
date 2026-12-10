/**
 * src/extractors/shine.ts
 *
 * SHINE_HUB    → search results (detail URLs + /page-N/ pagination)
 * SHINE_DETAIL → individual job
 *
 * W20: returns a PageOutcome for every path.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import { ShineSelectors } from '../config/shine.js';
import {
    classifyPageSignals,
    completedDetail,
    failedDetail,
    hubOutcome,
    readEvidence,
} from './outcome.js';
import type { DetailOutcome, HubOutcome } from './outcome.js';
import { readStructuredJob } from './structured.js';

const MAX_PAGES = 5;

export async function extractShineHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, addRequests, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[Shine-Hub] Processing: ${url}`);
    if (signals.blocked) {
        return hubOutcome('shine', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const container = await page
        .waitForSelector(ShineSelectors.hub.jobCard, { timeout: 15_000 })
        .catch(() => null);
    await page.waitForTimeout(800).catch(() => null);

    const cards = await page.locator(ShineSelectors.hub.jobCard).count().catch(() => 0);

    if (!container || cards === 0) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results'
            : signals.error
              ? `page error: ${signals.error}`
              : 'job cards missing — layout changed';
        log.warning(`[Shine-Hub] ${kind}: ${reason}`);
        return hubOutcome('shine', url, evidence, kind, { reason, counts: { cards } });
    }

    const enqueuedResult = await enqueueLinks({
        selector: ShineSelectors.hub.jobLink,
        label: 'SHINE_DETAIL',
        strategy: 'same-hostname'
    }).catch(() => null);
    const enqueued = enqueuedResult?.addedRequests.length ?? 0;

    const pageMatch = url.match(/\/page-(\d+)\//);
    const currentPage = pageMatch ? Number(pageMatch[1]) : 1;
    const capReached = currentPage >= MAX_PAGES;

    if (!capReached) {
        const nextPage = currentPage + 1;
        let nextUrl: string;
        if (pageMatch) {
            nextUrl = url.replace(/\/page-\d+\//, `/page-${nextPage}/`);
        } else {
            const parsed = new URL(url);
            parsed.pathname = parsed.pathname.replace(/\/?$/, `/page-${nextPage}/`);
            nextUrl = parsed.toString();
        }
        await addRequests([nextUrl], { label: 'SHINE_HUB' }).catch(() => null);
    }

    log.info(`[Shine-Hub] ${cards} card(s), ${enqueued} detail URL(s).`);

    return hubOutcome('shine', url, evidence, enqueued > 0 ? 'completed' : 'partial', {
        reason: enqueued === 0 ? `${cards} card(s) found but no detail link was usable` : undefined,
        counts: { cards, enqueued, extracted: 0, skipped: Math.max(0, cards - enqueued) },
        capReached
    });
}

export async function extractShineDetail(context: PlaywrightCrawlingContext): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[Shine-Detail] Extracting: ${url}`);
    if (signals.blocked) {
        return failedDetail('shine', url, evidence, 'blocked', signals.blocked);
    }

    const structured = await readStructuredJob(page, 'shine');
    if (structured) {
        return completedDetail('shine', url, { ...structured, source: 'shine' }, evidence, 'json-ld');
    }

    const titleEl = await page
        .waitForSelector(ShineSelectors.detail.title, { timeout: 12_000 })
        .catch(() => null);

    if (!titleEl) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title selector missing — layout changed';
        log.warning(`[Shine-Detail] ${kind}: ${reason}`);
        return failedDetail('shine', url, evidence, kind, reason);
    }

    const title = (await page.locator(ShineSelectors.detail.title).first().innerText().catch(() => '')).trim();
    const company = (await page.locator(ShineSelectors.detail.company).first().innerText().catch(() => '')).trim();
    const location = (await page.locator(ShineSelectors.detail.location).first().innerText().catch(() => '')).trim();
    const description = (await page.locator(ShineSelectors.detail.description).first().innerText().catch(() => '')).trim();
    const experience = (await page.locator(ShineSelectors.detail.experience).first().innerText().catch(() => '')).trim();
    const salary = (await page.locator(ShineSelectors.detail.salary).first().innerText().catch(() => '')).trim();
    const jobType = (await page.locator(ShineSelectors.detail.jobType).first().innerText().catch(() => '')).trim();

    if (!description) {
        return failedDetail('shine', url, evidence, 'drift', 'description selector empty — layout changed');
    }

    return completedDetail(
        'shine',
        url,
        {
            url,
            title,
            company: company || 'Unknown Company',
            location: location || undefined,
            description,
            experience: experience || undefined,
            salary: salary || undefined,
            jobType: jobType || undefined,
            source: 'shine',
            sourceTier: 'headless',
        },
        evidence
    );
}
