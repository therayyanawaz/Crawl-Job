/**
 * src/providers/jobstreet.ts
 *
 * Jobstreet / SEEK jobs provider — hits the public chalice-search JSON API.
 * Jobstreet (jobstreet.com, jobstreet.co.id) and SEEK (seek.com.au, seek.co.nz)
 * share the same SEEK infrastructure and expose a public, no-auth JSON search
 * endpoint at /api/chalice-search/v4/search.
 * Ported from career-ops/providers/jobstreet.mjs.
 *
 * This is an explicit-only provider (auto-detection is not supported — Jobstreet
 * is a job board aggregator, not a company ATS). Configure via:
 *
 *   - name: Jobstreet — ID
 *     provider: jobstreet
 *     searchKeywords: "software engineer"
 *     searchLocation: Jakarta      # optional location filter
 *     siteKey: ID-Main             # default: ID-Main
 *     countryCode: id              # default: id
 *     pageSize: 30                 # default: 30
 *     maxPages: 3                  # default: 3
 *
 * Features:
 *   - SSRF-safe host validation (8 allowed hosts across Jobstreet + SEEK regions)
 *   - Paginated search with configurable page size and max pages
 *   - Narrowed Solr fields for efficient payloads
 *   - Per-job URL validation against allowed hosts
 *   - 200ms rate-limit delay between pages
 */

import type { Job, Provider, ProviderEntry, ProviderContext } from './_types.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_API = 'https://id.jobstreet.com/api/chalice-search/v4/search';
const DEFAULT_SITE_KEY = 'ID-Main';
const DEFAULT_PAGE_SIZE = 30;
const DEFAULT_MAX_PAGES = 3;

const ALLOWED_JOBSTREET_HOSTS = new Set([
    'id.jobstreet.com',
    'www.jobstreet.com',
    'www.jobstreet.co.id',
    'jobstreet.com',
    'jobstreet.co.id',
    'sg.jobstreet.com',
    'my.jobstreet.com',
    'www.seek.com.au',
    'www.seek.co.nz',
]);

// ─── SSRF guard ──────────────────────────────────────────────────────────────

/**
 * Validates that the provided URL is a trusted Jobstreet/SEEK API endpoint.
 * Enforces HTTPS protocol and strict hostname matching.
 */
function assertJobstreetUrl(url: string): void {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`jobstreet: invalid URL: ${url}`);
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(`jobstreet: URL must use HTTPS: ${url}`);
    }
    if (!ALLOWED_JOBSTREET_HOSTS.has(parsed.hostname)) {
        throw new Error(
            `jobstreet: untrusted hostname "${parsed.hostname}" — must be one of: ${[...ALLOWED_JOBSTREET_HOSTS].join(', ')}`
        );
    }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Derive the job detail base URL from the API hostname. */
function deriveBaseUrl(apiUrl: string): string {
    try {
        const parsed = new URL(apiUrl);
        return `${parsed.protocol}//${parsed.hostname}`;
    } catch {
        return 'https://id.jobstreet.com';
    }
}

/** NaN-safe Date.parse */
function toEpochMs(value: unknown): number | undefined {
    if (!value) return undefined;
    const parsed = Date.parse(String(value));
    return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * Parse a single Jobstreet/SEEK API result into the canonical Job shape.
 * The SEEK chalice-search API returns objects like:
 *   { id, title, teaser, bulletText, branding: { companyName }, location,
 *     listingDate, salary, jobUrl }
 *
 * Exported as a named export for unit tests.
 */
export function parseJobstreetItem(
    item: Record<string, unknown> | null | undefined,
    baseUrl: string,
    fallbackCompany: string
): Job | null {
    if (!item || typeof item !== 'object') return null;

    const title = String(item.title ?? '').trim();
    if (!title) return null;

    // Resolve job URL — can be relative (/id/job/123) or absolute
    let url = '';
    const rawUrl = String(item.jobUrl ?? '').trim();
    if (rawUrl) {
        try {
            // Try absolute first
            const parsed = new URL(rawUrl);
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                url = parsed.href;
            }
        } catch {
            // Relative URL — prepend base
            if (rawUrl.startsWith('/')) {
                url = `${baseUrl}${rawUrl}`;
            }
        }
    }
    if (!url) return null;

    // Validate URL hostname belongs to allowed set
    try {
        const parsed = new URL(url);
        if (!ALLOWED_JOBSTREET_HOSTS.has(parsed.hostname)) return null;
        url = parsed.href;
    } catch {
        return null;
    }

    const branding = item.branding as Record<string, unknown> | undefined;
    const advertiser = item.advertiser as Record<string, unknown> | undefined;
    const company = String(
        branding?.companyName ?? item.companyName ?? advertiser?.description ?? fallbackCompany ?? ''
    ).trim();
    const location = String(item.location ?? '').trim();
    const postedAt = toEpochMs(item.listingDate);

    // The search API returns a short teaser, not the ad body. It is kept as a
    // teaser, never promoted to a description.
    return {
        title,
        url,
        sourceJobId: item.id != null ? String(item.id) : undefined,
        company,
        location,
        locations: location ? [location] : [],
        description: '',
        ...(postedAt !== undefined ? { postedAt } : {}),
        source: 'jobstreet',
    } as Job;
}

/**
 * Build the search URL with query parameters.
 */
function buildSearchUrl(
    apiUrl: string,
    params: {
        siteKey: string;
        keywords: string;
        location: string;
        pageSize: number;
        page: number;
    }
): string {
    const url = new URL(apiUrl);
    const { siteKey, keywords, location, pageSize, page } = params;

    if (siteKey) url.searchParams.set('siteKey', siteKey);
    if (keywords) url.searchParams.set('keywords', keywords);
    if (location) url.searchParams.set('where', location);
    url.searchParams.set('pageSize', String(pageSize));
    url.searchParams.set('page', String(page));

    // Request Solr fields relevant for job listings — narrower than the default
    // response which includes full ad body. Keeps payloads small.
    url.searchParams.set(
        'solrFields',
        'id,title,location,listingDate,jobUrl,companyName,branding.companyName,advertiser.description,salary'
    );

    return url.href;
}

// ─── Provider ────────────────────────────────────────────────────────────────

const provider: Provider = {
    id: 'jobstreet',

    detect(_entry: ProviderEntry): ProviderEntry | null {
        // Jobstreet is a job board aggregator, not a company ATS.
        // Auto-detection is intentionally not supported —
        // use `provider: jobstreet` explicitly in config.
        return null;
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = (entry.api as string) || DEFAULT_API;
        assertJobstreetUrl(apiUrl);
        const baseUrl = deriveBaseUrl(apiUrl);

        const siteKey = (entry.siteKey as string) || DEFAULT_SITE_KEY;
        const keywords = (entry.searchKeywords as string) || '';
        const searchLocation = (entry.searchLocation as string) || '';
        const pageSize = Number(entry.pageSize) || DEFAULT_PAGE_SIZE;
        const maxPages = Number(entry.maxPages) || DEFAULT_MAX_PAGES;
        const fallbackCompany = (entry.name as string) || '';

        const allJobs: Job[] = [];

        for (let page = 1; page <= maxPages; page++) {
            const searchUrl = buildSearchUrl(apiUrl, {
                siteKey,
                keywords,
                location: searchLocation,
                pageSize,
                page,
            });

            let json: any;
            try {
                json = await ctx.fetchJson(searchUrl, {
                    redirect: 'error',
                } as any);
            } catch (err: any) {
                // If page 1 fails, surface the error. Later pages failing is
                // non-fatal — return whatever we've collected so far.
                if (page === 1) throw err;
                console.error(`jobstreet: page ${page} fetch failed — ${err.message}`);
                break;
            }

            const data = Array.isArray(json?.data) ? json.data : [];
            if (data.length === 0) break;

            for (const item of data) {
                const job = parseJobstreetItem(item, baseUrl, fallbackCompany);
                if (job) allJobs.push(job);
            }

            // Stop if we got fewer results than pageSize (last page)
            if (data.length < pageSize) break;

            // Respect rate limits — small delay between pages
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        return allJobs;
    },
};

export default provider;
