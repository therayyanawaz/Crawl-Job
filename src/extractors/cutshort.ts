/**
 * src/extractors/cutshort.ts
 *
 * CUTSHORT_HUB    → search results (detail URLs + next page)
 * CUTSHORT_DETAIL → individual job
 *
 * W20: returns a PageOutcome so an empty page, a block page and a layout change
 * are distinguishable.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import { CutshortSelectors } from '../config/cutshort.js';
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

export async function extractCutshortHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, addRequests, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[Cutshort-Hub] Processing: ${url}`);
    if (signals.blocked) {
        return hubOutcome('cutshort', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const container = await page
        .waitForSelector(CutshortSelectors.hub.jobCard, { timeout: 15_000 })
        .catch(() => null);
    await page.waitForTimeout(800).catch(() => null);

    const cards = await page.locator(CutshortSelectors.hub.jobCard).count().catch(() => 0);

    if (!container || cards === 0) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results'
            : signals.error
              ? `page error: ${signals.error}`
              : 'job cards missing — layout changed';
        log.warning(`[Cutshort-Hub] ${kind}: ${reason}`);
        return hubOutcome('cutshort', url, evidence, kind, { reason, counts: { cards } });
    }

    const enqueuedResult = await enqueueLinks({
        selector: CutshortSelectors.hub.jobLink,
        label: 'CUTSHORT_DETAIL',
        strategy: 'same-hostname'
    }).catch(() => null);
    const enqueued = enqueuedResult?.addedRequests.length ?? 0;

    const currentUrl = new URL(url);
    const currentPage = Number(currentUrl.searchParams.get('page') ?? '1') || 1;
    const capReached = currentPage >= MAX_PAGES;

    if (!capReached) {
        currentUrl.searchParams.set('page', String(currentPage + 1));
        await addRequests([currentUrl.toString()], { label: 'CUTSHORT_HUB' }).catch(() => null);
    }

    log.info(`[Cutshort-Hub] ${cards} card(s), ${enqueued} detail URL(s).`);

    return hubOutcome('cutshort', url, evidence, enqueued > 0 ? 'completed' : 'partial', {
        reason: enqueued === 0 ? `${cards} card(s) found but no detail link was usable` : undefined,
        counts: { cards, enqueued, extracted: 0, skipped: Math.max(0, cards - enqueued) },
        capReached
    });
}

export async function extractCutshortDetail(
    context: PlaywrightCrawlingContext
): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[Cutshort-Detail] Extracting: ${url}`);
    if (signals.blocked) {
        return failedDetail('cutshort', url, evidence, 'blocked', signals.blocked);
    }

    const structured = await readStructuredJob(page, 'cutshort');
    if (structured) {
        return completedDetail('cutshort', url, { ...structured, source: 'cutshort' }, evidence, 'json-ld');
    }

    const titleEl = await page
        .waitForSelector(CutshortSelectors.detail.title, { timeout: 12_000 })
        .catch(() => null);

    if (!titleEl) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title selector missing — layout changed';
        log.warning(`[Cutshort-Detail] ${kind}: ${reason}`);
        return failedDetail('cutshort', url, evidence, kind, reason);
    }

    const title = (await page.locator(CutshortSelectors.detail.title).first().innerText().catch(() => '')).trim();
    const company = (await page.locator(CutshortSelectors.detail.company).first().innerText().catch(() => '')).trim();
    const location = (await page.locator(CutshortSelectors.detail.location).first().innerText().catch(() => '')).trim();
    const description = (await page.locator(CutshortSelectors.detail.description).first().innerText().catch(() => '')).trim();
    const experience = (await page.locator(CutshortSelectors.detail.experience).first().innerText().catch(() => '')).trim();
    const jobType = (await page.locator(CutshortSelectors.detail.jobType).first().innerText().catch(() => '')).trim();

    if (!description) {
        return failedDetail('cutshort', url, evidence, 'drift', 'description selector empty — layout changed');
    }

    return completedDetail(
        'cutshort',
        url,
        {
            url,
            title,
            company: company || 'Unknown Company',
            location: location || undefined,
            description,
            experience: experience || undefined,
            jobType: jobType || undefined,
            source: 'cutshort',
            sourceTier: 'headless',
        },
        evidence
    );
}
