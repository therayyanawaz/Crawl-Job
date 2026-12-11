/**
 * src/extractors/exampleBoard.ts
 *
 * The generic test board. It exists so the pipeline can be exercised without a
 * third-party site.
 *
 * W20: it returns a PageOutcome like every other extractor, so the router has
 * one contract to handle.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import { Selectors } from '../config.js';
import {
    classifyPageSignals,
    hubOutcome,
    readEvidence,
} from './outcome.js';
import type { HubOutcome } from './outcome.js';

export async function extractExampleBoard(
    context: PlaywrightCrawlingContext
): Promise<HubOutcome> {
    const { page, request, enqueueLinks, addRequests, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[ExampleBoard] Processing hub page: ${url}`);
    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        return hubOutcome('exampleboard', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const linksFound = await page
        .waitForSelector(Selectors.exampleBoard.jobLink, { timeout: 10_000 })
        .catch(() => null);
    const cards = await page.locator(Selectors.exampleBoard.jobLink).count().catch(() => 0);

    if (!linksFound || cards === 0) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'the board has no listings'
            : signals.error
              ? `page error: ${signals.error}`
              : 'job links missing — layout changed';
        log.warning(`[ExampleBoard] ${kind}: ${reason}`);
        return hubOutcome('exampleboard', url, evidence, kind, { reason, counts: { cards } });
    }

    const enqueuedResult = await enqueueLinks({
        selector: Selectors.exampleBoard.jobLink,
        label: 'JOB_DETAIL',
        strategy: 'same-domain'
    }).catch(() => null);
    const enqueued = enqueuedResult?.addedRequests.length ?? 0;

    const nextHref = await page.locator('.pagination-next')
        .evaluateAll(elements => elements[0]?.getAttribute('href') ?? null);
    if (nextHref) {
        const nextUrl = new URL(nextHref, url).toString();
        await addRequests([nextUrl], { label: 'BOARD_HUB' }).catch(() => null);
        log.info(`[ExampleBoard] Next page: ${nextUrl}`);
    }

    return hubOutcome('exampleboard', url, evidence, enqueued > 0 ? 'completed' : 'partial', {
        reason: enqueued === 0 ? `${cards} link(s) found but none was enqueued` : undefined,
        counts: { cards, enqueued, extracted: 0, skipped: Math.max(0, cards - enqueued) },
        capReached: !nextHref
    });
}
