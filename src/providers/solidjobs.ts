/**
 * src/providers/solidjobs.ts
 *
 * SolidJobs jobs provider — fetches from solid.jobs/public-api/offers/<division>.
 * Ported from career-ops/providers/solidjobs.mjs.
 *
 * Available divisions: it, engineering, marketing, sales, hr, logistics, finances, other
 * API docs: https://solid.jobs/public-api/offers/{division}
 *
 * Features:
 *   - SSRF-safe host validation (only solid.jobs)
 *   - Strict path prefix enforcement (/public-api/offers/)
 *   - HTTPS-only requirement
 *   - redirect: 'error' on fetch to prevent following malicious redirects
 *   - Configurable campaign parameter (SolidJobs requires this for traffic analytics)
 *     via entry.campaign (default: 'crawl-job')
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const ALLOWED_HOSTS = new Set(['solid.jobs']);

/**
 * Validates that the provided URL is a trusted SolidJobs API endpoint.
 * Enforces HTTPS protocol, strict hostname matching, and required path prefix.
 */
function assertUrl(url: string): void {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`solidjobs: invalid URL: ${url}`);
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(`solidjobs: URL must use HTTPS: ${url}`);
    }
    if (!ALLOWED_HOSTS.has(parsed.hostname)) {
        throw new Error(`solidjobs: untrusted hostname "${parsed.hostname}" — must be solid.jobs`);
    }
    if (!parsed.pathname.startsWith('/public-api/offers/')) {
        throw new Error(`solidjobs: URL path must start with /public-api/offers/: ${url}`);
    }
}

const provider: Provider = {
    id: 'solidjobs',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        try {
            const parsed = new URL(careersUrl);
            if (parsed.hostname === 'solid.jobs' && parsed.pathname.startsWith('/public-api/offers/')) {
                return { ...entry };
            }
        } catch {
            // Invalid URL — not a match
        }
        return null;
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const url = entry.careers_url;
        if (!url) throw new Error('solidjobs: careers_url required');

        assertUrl(url);

        // SolidJobs API requires a ?campaign= parameter for traffic analytics.
        // The parameter must contain only lowercase letters, numbers and dashes
        // (max 64 chars). Configurable via entry.campaign.
        const campaign = (entry.campaign as string) || 'crawl-job';
        const apiUrl = url.includes('?') ? `${url}&campaign=${encodeURIComponent(campaign)}` : `${url}?campaign=${encodeURIComponent(campaign)}`;

        // SSRF: never follow redirects
        const json = await ctx.fetchJson(apiUrl, {
            redirect: 'error',
        } as any);

        if (!json || !Array.isArray(json.jobs)) {
            const keys = json ? Object.keys(json).join(', ') : 'null';
            throw new Error(
                `solidjobs: unexpected API response — expected { jobs: [...] }, got keys: [${keys}]`
            );
        }

        const rawJobs: any[] = json.jobs;
        const company = (entry.name as string) || 'SolidJobs';

        return rawJobs
            .filter((j: any) => j && typeof j === 'object' && typeof j.url === 'string' && j.url.trim() !== '')
            .map((j: any) => ({
                title: j.title || '',
                url: j.url as string,
                sourceJobId: j.id != null ? String(j.id) : undefined,
                company: j.company || company,
                location: Array.isArray(j.locations)
                    ? j.locations.join(', ')
                    : typeof j.locations === 'string'
                        ? j.locations
                        : '',
                locations: Array.isArray(j.locations)
                    ? j.locations.filter((v: unknown): v is string => typeof v === 'string')
                    : [],
                description: typeof j.description === 'string' ? j.description : '',
                descriptionFormat: 'html' as const,
                postedAt: typeof j.publishedAt === 'string' ? Date.parse(j.publishedAt) || undefined : undefined,
                source: 'solidjobs' as const,
            }));
    },
};

export default provider;
