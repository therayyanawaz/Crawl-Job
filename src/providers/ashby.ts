/**
 * src/providers/ashby.ts
 *
 * Ashby jobs provider — fetches from jobs.ashbyhq.com posting-api.
 * Ported from career-ops/providers/ashby.mjs.
 *
 * Features:
 *   - 30s timeout (Ashby is slow)
 *   - 2 retries with exponential backoff + jitter
 *   - Compensation normalisation (annualises hourly/daily/weekly/monthly)
 *   - Multi-location aggregation
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const ASHBY_TIMEOUT_MS = 30_000;
const ASHBY_RETRIES = 2;
const ASHBY_RE = /^https:\/\/(?:jobs|careers)\.ashbyhq\.com\/([a-z0-9-]+)/;

const INTERVAL_MULTIPLIERS: Record<string, number> = {
    yearly: 1,
    annual: 1,
    monthly: 12,
    weekly: 52,
    daily: 260,
    hourly: 2080,
};

function parseCompensation(comp: any): string | undefined {
    if (!comp) return undefined;
    const min = comp.minValue ?? comp.min ?? comp.salaryRange?.min;
    const max = comp.maxValue ?? comp.max ?? comp.salaryRange?.max;
    const currency = comp.currency ?? 'USD';
    const interval = (comp.interval ?? '').toLowerCase();

    const multiplier = INTERVAL_MULTIPLIERS[interval] ?? 1;

    let annualMin: number | undefined;
    let annualMax: number | undefined;

    if (typeof min === 'number') {
        annualMin = Math.round(min * multiplier);
    }
    if (typeof max === 'number') {
        annualMax = Math.round(max * multiplier);
    }

    // Ensure min <= max
    if (annualMin != null && annualMax != null && annualMin > annualMax) {
        [annualMin, annualMax] = [annualMax, annualMin];
    }

    if (annualMin == null && annualMax == null) return undefined;

    const parts: string[] = [];
    if (annualMin != null) parts.push(`$${annualMin.toLocaleString()}`);
    if (annualMax != null) parts.push(`$${annualMax.toLocaleString()}`);

    return `${currency} ${parts.join(' – ')} /yr`;
}

function formatLocation(job: any): string {
    const parts: string[] = [];
    if (job.location) parts.push(job.location);
    if (job.secondaryLocations?.length) {
        for (const loc of job.secondaryLocations) {
            const addrParts: string[] = [];
            if (loc.locality) addrParts.push(loc.locality);
            if (loc.country) addrParts.push(loc.country);
            if (addrParts.length) parts.push(addrParts.join(', '));
        }
    }
    return [...new Set(parts)].join('; ');
}

const provider: Provider = {
    id: 'ashby',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(ASHBY_RE);
        if (!match) return null;

        const slug = match[1];
        return {
            ...entry,
            api: `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = entry.api;
        if (!apiUrl) {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            return fetchAshbyJobs(detected.api as string, entry.name as string, ctx);
        }
        return fetchAshbyJobs(apiUrl as string, entry.name as string, ctx);
    },
};

async function fetchAshbyJobs(
    apiUrl: string,
    company: string,
    ctx: ProviderContext
): Promise<Job[]> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= ASHBY_RETRIES; attempt++) {
        try {
            if (attempt > 0) {
                const backoff = Math.pow(2, attempt) * 1000 + Math.random() * 2000;
                await new Promise(r => setTimeout(r, backoff));
            }

            const data = await ctx.fetchJson(apiUrl, {
                timeoutMs: ASHBY_TIMEOUT_MS,
            });

            const rawJobs = data.jobs ?? [];
            if (!Array.isArray(rawJobs)) return [];

            return rawJobs
                .filter((j: any) => j.title && j.id)
                .map((j: any) => ({
                    title: j.title,
                    url: `https://jobs.ashbyhq.com/${new URL(apiUrl).pathname.split('/').pop()}/${j.id}`,
                    company: company || 'Unknown Company',
                    location: formatLocation(j),
                    description: j.descriptionHtml ?? '',
                    salary: parseCompensation(j.compensation),
                    postedAt: j.publishedDate
                        ? new Date(j.publishedDate).getTime()
                        : undefined,
                    source: 'ashby',
                }));
        } catch (err: any) {
            lastError = err;
            // Retry on timeouts and 5xx
            if (!err.message?.includes('timeout') && !err.message?.includes('500')) {
                throw err;
            }
        }
    }

    throw lastError ?? new Error('Ashby fetch failed after retries');
}

export default provider;
