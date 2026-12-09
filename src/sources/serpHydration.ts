/**
 * W19 — hydrate a discovery candidate into a real observation.
 *
 * A search result only proves that a link exists. This step fetches the page
 * with the guarded transport and reads its structured JobPosting data. A page
 * without that data stays unhydrated and is reported, never filled in with
 * guesses.
 */

import { fetchText } from '../providers/_http.js';
import { parseJsonLdScripts, jobPostingToRawListing } from './jsonLd.js';
import type { RawJobListing } from './types.js';

export interface HydrationOptions {
    max?: number;
    concurrency?: number;
    timeoutMs?: number;
    /** Injectable page loader; defaults to the guarded HTTP transport. */
    loadHtml?: (url: string, timeoutMs: number) => Promise<string>;
}

export interface HydrationOutcome {
    hydrated: RawJobListing[];
    failed: Array<{ url: string; reason: string }>;
    attempted: number;
}

function extractScripts(html: string): string[] {
    const scripts: string[] = [];
    const pattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(html)) !== null) {
        scripts.push(match[1]);
    }

    return scripts;
}

/** Reads JSON-LD JobPosting data from one page's HTML. */
export function listingsFromHtml(html: string, source: string): RawJobListing[] {
    const postings = parseJsonLdScripts(extractScripts(html));
    return postings
        .map((node) => jobPostingToRawListing(node, { source }))
        .filter((listing): listing is RawJobListing => listing !== null);
}

export async function hydrateSerpCandidates(
    candidates: RawJobListing[],
    options: HydrationOptions = {}
): Promise<HydrationOutcome> {
    const max = Math.max(0, Math.floor(options.max ?? 10));
    const concurrency = Math.max(1, Math.floor(options.concurrency ?? 3));
    const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? 15_000));
    const loadHtml =
        options.loadHtml ?? (async (url: string, timeout: number) => fetchText(url, { timeoutMs: timeout }));

    const targets = candidates.slice(0, max);
    const hydrated: RawJobListing[] = [];
    const failed: Array<{ url: string; reason: string }> = [];
    let cursor = 0;

    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
        while (cursor < targets.length) {
            const candidate = targets[cursor++];
            try {
                const html = await loadHtml(candidate.url, timeoutMs);
                const listings = listingsFromHtml(html, candidate.source);

                if (listings.length === 0) {
                    failed.push({
                        url: candidate.url,
                        reason: 'no JobPosting structured data on the page',
                    });
                    continue;
                }

                // Keep the requested source and never claim a different URL than
                // the one the structured data published.
                hydrated.push(
                    ...listings.map((listing) => ({
                        ...listing,
                        source: candidate.source,
                        sourceTier: candidate.sourceTier,
                    }))
                );
            } catch (error) {
                failed.push({
                    url: candidate.url,
                    reason: error instanceof Error ? error.message : 'page load failed',
                });
            }
        }
    });

    await Promise.all(workers);

    return { hydrated, failed, attempted: targets.length };
}

/** Counts JobPosting nodes without converting them (diagnostics). */
export function countJobPostings(html: string): number {
    return parseJsonLdScripts(extractScripts(html)).length;
}
