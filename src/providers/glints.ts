/**
 * src/providers/glints.ts
 *
 * Glints jobs provider — hits the undocumented public GraphQL endpoint.
 * Glints (glints.com) covers Singapore, Indonesia, Malaysia, and Vietnam.
 * Ported from career-ops/providers/glints.mjs.
 *
 * This is an explicit-only provider (auto-detection is not supported —
 * Glints is a job board aggregator, not a company ATS). Configure via:
 *
 *   - name: Glints — ID
 *     provider: glints
 *     searchKeywords: "software engineer"
 *     countryCode: ID          # default: ID
 *     pageSize: 30             # default: 30
 *     maxPages: 3              # default: 3
 *     graphqlQuery: ...        # custom GraphQL query (optional)
 *
 * Features:
 *   - SSRF-safe host validation (glints.com, www.glints.com, glints.id)
 *   - Configurable GraphQL query with default reverse-engineered schema
 *   - Offset-based pagination with rate-limit courtesy delay
 *   - Per-job URL validation against allowed hosts
 */

import type { Job, Provider, ProviderEntry, ProviderContext } from './_types.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_API = 'https://glints.com/api/graphql';
const DEFAULT_COUNTRY = 'ID';
const DEFAULT_PAGE_SIZE = 30;
const DEFAULT_MAX_PAGES = 3;

const ALLOWED_GLINTS_HOSTS = new Set([
    'glints.com',
    'www.glints.com',
    'glints.id',
]);

// Default GraphQL query — based on reverse-engineered schema.
// Field names are best-guess; adjust via `graphqlQuery` in the entry config
// if the schema changes or differs by region.
const DEFAULT_GRAPHQL_QUERY = `
query SearchJobs($keywords: String!, $country: String!, $limit: Int!, $offset: Int!) {
  opportunities(
    filters: { keywords: $keywords, countryCode: $country }
    first: $limit
    offset: $offset
  ) {
    data {
      id
      title
      company {
        name
      }
      location
      salary {
        min
        max
        currency
      }
      postedAt
      url
    }
    totalCount
  }
}`;

// ─── SSRF guard ──────────────────────────────────────────────────────────────

/**
 * Validates that the provided URL is a trusted Glints API endpoint.
 * Enforces HTTPS protocol and strict hostname matching.
 */
function assertGlintsUrl(url: string): void {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`glints: invalid URL: ${url}`);
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(`glints: URL must use HTTPS: ${url}`);
    }
    if (!ALLOWED_GLINTS_HOSTS.has(parsed.hostname)) {
        throw new Error(`glints: untrusted hostname "${parsed.hostname}" — must be one of: ${[...ALLOWED_GLINTS_HOSTS].join(', ')}`);
    }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** NaN-safe Date.parse */
function toEpochMs(value: unknown): number | undefined {
    if (!value) return undefined;
    const parsed = Date.parse(String(value));
    return Number.isNaN(parsed) ? undefined : parsed;
}

/** Derive the job detail base URL from the API hostname. */
function deriveBaseUrl(apiUrl: string): string {
    try {
        const parsed = new URL(apiUrl);
        return `${parsed.protocol}//${parsed.hostname}`;
    } catch {
        return 'https://glints.com';
    }
}

/**
 * Parse a single Glints opportunity into the canonical Job shape.
 *
 * Exported as a named export for unit tests.
 */
export function parseGlintsItem(
    item: Record<string, unknown> | null | undefined,
    baseUrl: string,
    fallbackCompany: string
): Job | null {
    if (!item || typeof item !== 'object') return null;

    const title = String(item.title ?? '').trim();
    if (!title) return null;

    // Resolve job URL
    let url = String(item.url ?? '').trim();
    if (url) {
        try {
            // Try absolute URL first
            const parsed = new URL(url);
            url = parsed.href;
        } catch {
            // Relative URL — prepend base
            if (url.startsWith('/')) {
                url = `${baseUrl}${url}`;
            }
        }
    }
    if (!url) return null;

    // Validate URL hostname — allow glints.com, its subdomains, and glints.id
    try {
        const parsed = new URL(url);
        const hostname = parsed.hostname;
        const allowed = ALLOWED_GLINTS_HOSTS.has(hostname) || hostname.endsWith('.glints.com');
        if (!allowed) return null;
        url = parsed.href;
    } catch {
        return null;
    }

    const companyRaw = (item.company as Record<string, unknown> | undefined)?.name;
    const company = String(companyRaw ?? fallbackCompany ?? '').trim();
    const location = String(item.location ?? '').trim();
    const postedAt = toEpochMs(item.postedAt);

    const description = typeof item.description === 'string' ? item.description : '';

    return {
        title,
        url,
        sourceJobId: item.id != null ? String(item.id) : undefined,
        company,
        location,
        locations: location ? [location] : [],
        description,
        descriptionFormat: 'html',
        ...(postedAt !== undefined ? { postedAt } : {}),
        source: 'glints',
    } as Job;
}

/**
 * Execute a single GraphQL query page via POST.
 */
async function graphqlPage(
    apiUrl: string,
    query: string,
    variables: Record<string, unknown>,
    ctx: ProviderContext
): Promise<any> {
    const body = JSON.stringify({ query, variables });
    try {
        const res = await ctx.fetchJson(apiUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            redirect: 'error',
        } as any);
        return res;
    } catch (err: any) {
        // On POST, some servers return non-JSON errors; attempt text fallback
        if (err.status && err.body) {
            let detail = '';
            try {
                const parsed = JSON.parse(err.body as string);
                detail = (parsed.errors?.[0]?.message as string) || (err.body as string).slice(0, 200);
            } catch {
                detail = (err.body as string).slice(0, 200);
            }
            throw new Error(`glints: HTTP ${err.status} — ${detail}`);
        }
        throw err;
    }
}

// ─── Provider ────────────────────────────────────────────────────────────────

const provider: Provider = {
    id: 'glints',

    detect(_entry: ProviderEntry): ProviderEntry | null {
        // Glints is a job board aggregator, not a company ATS.
        // Auto-detection is intentionally not supported —
        // use `provider: glints` explicitly in config.
        return null;
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = (entry.api as string) || DEFAULT_API;
        assertGlintsUrl(apiUrl);
        const baseUrl = deriveBaseUrl(apiUrl);

        const query = (entry.graphqlQuery as string) || DEFAULT_GRAPHQL_QUERY;
        const keywords = (entry.searchKeywords as string) || '';
        const country = (entry.countryCode as string) || DEFAULT_COUNTRY;
        const pageSize = Number(entry.pageSize) || DEFAULT_PAGE_SIZE;
        const maxPages = Number(entry.maxPages) || DEFAULT_MAX_PAGES;
        const fallbackCompany = (entry.name as string) || '';

        const allJobs: Job[] = [];
        let totalCount: number | null = null; // API may tell us when to stop

        for (let page = 0; page < maxPages; page++) {
            const offset = page * pageSize;
            const variables = { keywords, country, limit: pageSize, offset };

            let json: any;
            try {
                json = await graphqlPage(apiUrl, query, variables, ctx);
            } catch (err: any) {
                if (page === 0) throw err;
                console.error(`glints: page ${page} fetch failed — ${err.message}`);
                break;
            }

            // Handle both GraphQL response shapes:
            //   { data: { opportunities: { data: [...], totalCount: N } } }
            //   { data: { opportunities: [...] } }
            const opportunities = json?.data?.opportunities;
            if (!opportunities) {
                if (page === 0) {
                    throw new Error(
                        `glints: unexpected API response — ${JSON.stringify(json).slice(0, 200)}`
                    );
                }
                break;
            }

            const data = Array.isArray(opportunities)
                ? opportunities
                : Array.isArray(opportunities.data)
                    ? opportunities.data
                    : [];

            if (typeof opportunities.totalCount === 'number') {
                totalCount = opportunities.totalCount;
            }

            if (data.length === 0) break;

            for (const item of data) {
                const job = parseGlintsItem(item, baseUrl, fallbackCompany);
                if (job) allJobs.push(job);
            }

            // Stop conditions
            if (totalCount != null && allJobs.length >= totalCount) break;
            if (data.length < pageSize) break;

            // Rate-limit courtesy delay
            await new Promise(resolve => setTimeout(resolve, 300));
        }

        return allJobs;
    },
};

export default provider;
