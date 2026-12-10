/**
 * src/extractors/wellfound.ts
 *
 * WELLFOUND_HUB    → /jobs search (React SPA, obfuscated classes)
 * WELLFOUND_DETAIL → individual job
 *
 * W20: a Cloudflare challenge is `blocked`, a real zero is `completed_empty`,
 * and only links that look like a posting (/jobs/<id>-<slug>) are enqueued.
 */

import type { PlaywrightCrawlingContext } from 'crawlee';
import {
    classifyPageSignals,
    completedDetail,
    failedDetail,
    hubOutcome,
    readEvidence,
} from './outcome.js';
import type { DetailOutcome, HubOutcome } from './outcome.js';
import { readStructuredJob } from './structured.js';

/** Wellfound detail URLs are /jobs/<id>-<slug>; /jobs and /jobs/ are hubs. */
export function isWellfoundDetailUrl(rawUrl: string): boolean {
    try {
        const path = new URL(rawUrl).pathname;
        return /^\/jobs\/\d+/.test(path) || /^\/jobs\/[a-z0-9-]+-\d+\/?$/i.test(path);
    } catch {
        return false;
    }
}

export async function extractWellfoundHub(context: PlaywrightCrawlingContext): Promise<HubOutcome> {
    const { page, request, enqueueLinks, addRequests, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[Wellfound-Hub] Processing: ${url}`);

    // The SPA needs a moment before the challenge (if any) or the cards appear.
    await page.waitForTimeout(3_000).catch(() => null);

    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        log.warning(`[Wellfound-Hub] blocked (${signals.blocked}): ${url}`);
        return hubOutcome('wellfound', url, evidence, 'blocked', { reason: signals.blocked });
    }

    const links = await page
        .locator('a[href*="/jobs/"]')
        .evaluateAll((nodes) => nodes.map((node) => (node as HTMLAnchorElement).href ?? ''))
        .catch(() => [] as string[]);

    const cards = links.length;
    const detailUrls = [...new Set(links.filter((href) => href && isWellfoundDetailUrl(href)))];

    if (cards === 0 || detailUrls.length === 0) {
        const kind = signals.empty ? 'completed_empty' : 'drift';
        const reason = signals.empty
            ? 'the search returned no results'
            : cards === 0
              ? 'no job links found — layout changed or the SPA did not render'
              : `${cards} link(s) found but none was a posting URL`;
        log.warning(`[Wellfound-Hub] ${kind}: ${reason}`);
        return hubOutcome('wellfound', url, evidence, kind, {
            reason,
            counts: { cards, enqueued: 0, extracted: 0, skipped: cards }
        });
    }

    const enqueuedResult = await addRequests(detailUrls, { label: 'WELLFOUND_DETAIL' }).catch(() => null);
    const enqueued = enqueuedResult?.addedRequests.length ?? 0;

    log.info(`[Wellfound-Hub] ${cards} link(s), ${enqueued} detail URL(s).`);

    return hubOutcome('wellfound', url, evidence, 'completed', {
        counts: { cards, enqueued, extracted: 0, skipped: Math.max(1, cards - enqueued) },
        // Wellfound paginates inside the SPA; no safe URL pagination exists.
        capReached: true
    });
}

export async function extractWellfoundDetail(
    context: PlaywrightCrawlingContext
): Promise<DetailOutcome> {
    const { page, request, log } = context;
    const url = request.loadedUrl ?? request.url;

    log.info(`[Wellfound-Detail] Extracting: ${url}`);
    await page.waitForTimeout(2_000).catch(() => null);

    const evidence = await readEvidence(page, url);
    const signals = classifyPageSignals(evidence);

    if (signals.blocked) {
        return failedDetail('wellfound', url, evidence, 'blocked', signals.blocked);
    }

    const structured = await readStructuredJob(page, 'wellfound');
    if (structured) {
        return completedDetail('wellfound', url, { ...structured, source: 'wellfound' }, evidence, 'json-ld');
    }

    const title = (await page.locator('h1, h2').first().innerText().catch(() => '')).trim();
    const pageTitle = await page.title().catch(() => '');
    const description = (
        await page.locator('main, [class*="description"], article').first().innerText().catch(() => '')
    ).trim();

    if (!title || !description) {
        const kind = signals.empty ? 'completed_empty' : signals.error ? 'navigation' : 'drift';
        const reason = signals.empty
            ? 'posting is closed'
            : signals.error
              ? `page error: ${signals.error}`
              : 'title or description missing — layout changed';
        log.warning(`[Wellfound-Detail] ${kind}: ${reason}`);
        return failedDetail('wellfound', url, evidence, kind, reason);
    }

    const companyMatch = pageTitle.match(/at\s+(.+?)(?:\||$)/i);
    const company = companyMatch ? companyMatch[1].trim() : '';

    return completedDetail(
        'wellfound',
        url,
        {
            url,
            title,
            company: company || 'Unknown Company',
            description,
            source: 'wellfound',
            sourceTier: 'headless',
        },
        evidence
    );
}
