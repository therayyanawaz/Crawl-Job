/**
 * W20 — structured job data first.
 *
 * Job pages increasingly publish schema.org JobPosting data. Reading it is
 * cheaper and more accurate than selectors, so every detail extractor tries it
 * before falling back to CSS selectors or a model.
 */

import { parseJsonLdScripts, jobPostingToRawListing } from '../sources/jsonLd.js';
import type { RawJobListing } from '../sources/types.js';

function extractScripts(html: string): string[] {
    const scripts: string[] = [];
    const pattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(html)) !== null) {
        scripts.push(match[1]);
    }

    return scripts;
}

/**
 * Returns the first usable JobPosting as a pipeline record, or null when the
 * page publishes none. `source` overrides the adapter name so the record keeps
 * the site identity the crawler uses.
 */
export function readStructuredJobFromHtml(
    html: string,
    source: string
): Record<string, unknown> | null {
    if (!html || !html.includes('JobPosting')) return null;

    for (const node of parseJsonLdScripts(extractScripts(html))) {
        const listing: RawJobListing | null = jobPostingToRawListing(node, { source });
        if (!listing) continue;

        // The ingestion contract needs a real description; a posting without one
        // is not a complete record, so selectors (or the model) still get a turn.
        if (listing.description.trim().length === 0) continue;

        return {
            url: listing.url,
            title: listing.title,
            company: listing.company || 'Unknown Company',
            location: listing.location,
            description: listing.description,
            descriptionFormat: listing.descriptionFormat,
            postedDate: listing.postedDate,
            jobType: listing.jobType,
            salary: listing.salary,
            platformJobId: listing.platformJobId,
            remoteMode: listing.remoteMode,
            locations: listing.locations,
            compensation: listing.compensation,
            source: listing.source,
        };
    }

    return null;
}

export async function readStructuredJob(
    page: { content(): Promise<string> },
    source: string
): Promise<Record<string, unknown> | null> {
    const html = await page.content().catch(() => '');
    return readStructuredJobFromHtml(html, source);
}
