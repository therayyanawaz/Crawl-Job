/**
 * src/extractors/foundit.ts
 *
 * FOUNDIT_HUB    → search results (detail URLs + paginated pages)
 * FOUNDIT_DETAIL → individual job
 *
 * W20: returns a PageOutcome for every path.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import { FounditSelectors } from '../config/foundit.js';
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
const FOUNDIT_PAGE_SIZE = 15;

export async function extractFounditHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, addRequests, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[Foundit-Hub] Processing: ${url}`);
    if (signals.blocked) {
        return hubOutcome('foundit', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const container = await page
        .waitForSelector(FounditSelectors.hub.jobCard, { timeout: 15_000 })
        .catch(() => null);
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => null);

    const cards = await page.locator(FounditSelectors.hub.jobCard).count().catch(() => 0);

    if (!container || cards === 0) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results'
            : signals.error
              ? `page error: ${signals.error}`
              : 'job cards missing — layout changed';
        log.warning(`[Foundit-Hub] ${kind}: ${reason}`);
        return hubOutcome('foundit', url, evidence, kind, { reason, counts: { cards } });
    }

    const enqueuedResult = await enqueueLinks({
        selector: FounditSelectors.hub.jobLink,
        label: 'FOUNDIT_DETAIL',
        strategy: 'same-hostname'
    }).catch(() => null);
    const enqueued = enqueuedResult?.addedRequests.length ?? 0;

    const currentUrl = new URL(url);
    const currentStart = Number(currentUrl.searchParams.get('start') ?? '0') || 0;
    const currentPage = Math.floor(currentStart / FOUNDIT_PAGE_SIZE) + 1;
    const capReached = currentPage >= MAX_PAGES;

    if (!capReached) {
        currentUrl.searchParams.set('start', String(currentStart + FOUNDIT_PAGE_SIZE));
        await addRequests([currentUrl.toString()], { label: 'FOUNDIT_HUB' }).catch(() => null);
    }

    log.info(`[Foundit-Hub] ${cards} card(s), ${enqueued} detail URL(s).`);

    return hubOutcome('foundit', url, evidence, enqueued > 0 ? 'completed' : 'partial', {
        reason: enqueued === 0 ? `${cards} card(s) found but no detail link was usable` : undefined,
        counts: { cards, enqueued, extracted: 0, skipped: Math.max(0, cards - enqueued) },
        capReached
    });
}

export async function extractFounditDetail(
    context: PlaywrightCrawlingContext
): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[Foundit-Detail] Extracting: ${url}`);
    if (signals.blocked) {
        return failedDetail('foundit', url, evidence, 'blocked', signals.blocked);
    }

    const structured = await readStructuredJob(page, 'foundit');
    if (structured) {
        return completedDetail('foundit', url, { ...structured, source: 'foundit' }, evidence, 'json-ld');
    }

    const titleEl = await page
        .waitForSelector(FounditSelectors.detail.title, { timeout: 12_000 })
        .catch(() => null);

    if (!titleEl) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title selector missing — layout changed';
        log.warning(`[Foundit-Detail] ${kind}: ${reason}`);
        return failedDetail('foundit', url, evidence, kind, reason);
    }

    const title = (await page.locator(FounditSelectors.detail.title).first().innerText().catch(() => '')).trim();
    const company = (await page.locator(FounditSelectors.detail.company).first().innerText().catch(() => '')).trim();
    const location = (await page.locator(FounditSelectors.detail.location).first().innerText().catch(() => '')).trim();
    const description = (await page.locator(FounditSelectors.detail.description).first().innerText().catch(() => '')).trim();
    const experience = (await page.locator(FounditSelectors.detail.experience).first().innerText().catch(() => '')).trim();
    const salary = (await page.locator(FounditSelectors.detail.salary).first().innerText().catch(() => '')).trim();
    const jobType = (await page.locator(FounditSelectors.detail.jobType).first().innerText().catch(() => '')).trim();

    if (!description) {
        return failedDetail('foundit', url, evidence, 'drift', 'description selector empty — layout changed');
    }

    return completedDetail(
        'foundit',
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
            source: 'foundit',
            sourceTier: 'headless',
        },
        evidence
    );
}
