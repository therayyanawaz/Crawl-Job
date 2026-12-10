/**
 * src/extractors/timesjobs.ts
 *
 * TIMESJOBS_HUB    → search results (detail URLs + ?sequence= pagination)
 * TIMESJOBS_DETAIL → individual job
 *
 * W20: returns a PageOutcome for every path.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import { TimesJobsSelectors } from '../config/timesjobs.js';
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

export async function extractTimesJobsHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, addRequests, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[TimesJobs-Hub] Processing: ${url}`);
    if (signals.blocked) {
        return hubOutcome('timesjobs', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const container = await page
        .waitForSelector(TimesJobsSelectors.hub.jobCard, { timeout: 15_000 })
        .catch(() => null);
    await page.waitForTimeout(800).catch(() => null);

    const cards = await page.locator(TimesJobsSelectors.hub.jobCard).count().catch(() => 0);

    if (!container || cards === 0) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results'
            : signals.error
              ? `page error: ${signals.error}`
              : 'job cards missing — layout changed';
        log.warning(`[TimesJobs-Hub] ${kind}: ${reason}`);
        return hubOutcome('timesjobs', url, evidence, kind, { reason, counts: { cards } });
    }

    const enqueuedResult = await enqueueLinks({
        selector: TimesJobsSelectors.hub.jobLink,
        label: 'TIMESJOBS_DETAIL',
        strategy: 'same-hostname'
    }).catch(() => null);
    const enqueued = enqueuedResult?.addedRequests.length ?? 0;

    const currentUrl = new URL(url);
    const currentPage = Number(currentUrl.searchParams.get('sequence') ?? '1') || 1;
    const capReached = currentPage >= MAX_PAGES;

    if (!capReached) {
        currentUrl.searchParams.set('sequence', String(currentPage + 1));
        await addRequests([currentUrl.toString()], { label: 'TIMESJOBS_HUB' }).catch(() => null);
    }

    log.info(`[TimesJobs-Hub] ${cards} card(s), ${enqueued} detail URL(s).`);

    return hubOutcome('timesjobs', url, evidence, enqueued > 0 ? 'completed' : 'partial', {
        reason: enqueued === 0 ? `${cards} card(s) found but no detail link was usable` : undefined,
        counts: { cards, enqueued, extracted: 0, skipped: Math.max(0, cards - enqueued) },
        capReached
    });
}

export async function extractTimesJobsDetail(
    context: PlaywrightCrawlingContext
): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    log.info(`[TimesJobs-Detail] Extracting: ${url}`);
    if (signals.blocked) {
        return failedDetail('timesjobs', url, evidence, 'blocked', signals.blocked);
    }

    const structured = await readStructuredJob(page, 'timesjobs');
    if (structured) {
        return completedDetail('timesjobs', url, { ...structured, source: 'timesjobs' }, evidence, 'json-ld');
    }

    const titleEl = await page
        .waitForSelector(TimesJobsSelectors.detail.title, { timeout: 12_000 })
        .catch(() => null);

    if (!titleEl) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title selector missing — layout changed';
        log.warning(`[TimesJobs-Detail] ${kind}: ${reason}`);
        return failedDetail('timesjobs', url, evidence, kind, reason);
    }

    const title = (await page.locator(TimesJobsSelectors.detail.title).first().innerText().catch(() => '')).trim();
    const companyRaw = await page.locator(TimesJobsSelectors.detail.company).first().innerText().catch(() => '');
    const company = companyRaw.replace(/<[^>]*>?/gm, '').trim();
    const location = (await page.locator(TimesJobsSelectors.detail.location).first().innerText().catch(() => '')).trim();
    const description = (await page.locator(TimesJobsSelectors.detail.description).first().innerText().catch(() => '')).trim();
    const experience = (await page.locator(TimesJobsSelectors.detail.experience).first().innerText().catch(() => '')).trim();

    if (!description) {
        return failedDetail('timesjobs', url, evidence, 'drift', 'description selector empty — layout changed');
    }

    return completedDetail(
        'timesjobs',
        url,
        {
            url,
            title,
            company: company || 'Unknown Company',
            location: location || undefined,
            description,
            experience: experience || undefined,
            source: 'timesjobs',
            sourceTier: 'headless',
        },
        evidence
    );
}
