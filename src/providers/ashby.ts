/**
 * src/providers/ashby.ts
 *
 * Ashby jobs provider — fetches from the public posting API.
 *
 * Contract notes (W17):
 *   - The board slug comes from the careers URL; a posting id is optional.
 *   - jobUrl is the applicant-facing page; applyUrl is the application form.
 *   - publishedAt is the posting time; updatedAt is separate.
 *   - isListed === false means the posting is not public.
 *   - Compensation carries its own currency and interval; nothing is invented.
 */

import type { Provider, ProviderEntry, Job, ProviderContext, JobCompensation } from './_types.js';

const ASHBY_TIMEOUT_MS = 30_000;
const ASHBY_RETRIES = 2;
const ASHBY_RE = /^https:\/\/(?:jobs|careers)\.ashbyhq\.com\/([a-z0-9-]+)/i;

const INTERVAL_MULTIPLIERS: Record<string, number> = {
    yearly: 1,
    annual: 1,
    monthly: 12,
    weekly: 52,
    daily: 260,
    hourly: 2080,
};

function parseCompensation(comp: any): JobCompensation | undefined {
    if (!comp || typeof comp !== 'object') return undefined;

    const min = comp.minValue ?? comp.min ?? comp.salaryRange?.min;
    const max = comp.maxValue ?? comp.max ?? comp.salaryRange?.max;
    const currency =
        typeof comp.currencyCode === 'string'
            ? comp.currencyCode
            : typeof comp.currency === 'string'
                ? comp.currency
                : null;
    const interval = String(comp.interval ?? '').toLowerCase();
    const multiplier = INTERVAL_MULTIPLIERS[interval];

    if (typeof min !== 'number' && typeof max !== 'number') return undefined;

    // Without a known interval the amounts cannot be annualised honestly.
    const annualMin = typeof min === 'number' && multiplier ? Math.round(min * multiplier) : null;
    const annualMax = typeof max === 'number' && multiplier ? Math.round(max * multiplier) : null;

    if (annualMin != null && annualMax != null && annualMin > annualMax) {
        return {
            annualMin: annualMax,
            annualMax: annualMin,
            currency,
            period: 'year',
            evidence: typeof comp.compensationTierSummary === 'string' ? comp.compensationTierSummary : null,
        };
    }

    return {
        annualMin,
        annualMax,
        currency,
        period: multiplier ? 'year' : 'unknown',
        evidence: typeof comp.compensationTierSummary === 'string' ? comp.compensationTierSummary : null,
    };
}

function formatSalary(comp: JobCompensation | undefined): string | undefined {
    if (!comp) return undefined;
    if (comp.annualMin == null && comp.annualMax == null) return undefined;

    const currency = comp.currency ?? '';
    const amounts: string[] = [];
    if (comp.annualMin != null) amounts.push(comp.annualMin.toLocaleString('en-US'));
    if (comp.annualMax != null) amounts.push(comp.annualMax.toLocaleString('en-US'));

    return `${currency} ${amounts.join(' – ')} /yr`.trim();
}

function formatLocations(job: any): string[] {
    const parts: string[] = [];
    if (typeof job.location === 'string' && job.location.trim()) parts.push(job.location.trim());

    if (Array.isArray(job.secondaryLocations)) {
        for (const loc of job.secondaryLocations) {
            const addrParts: string[] = [];
            if (loc?.location) addrParts.push(String(loc.location));
            if (loc?.address?.postalAddress?.addressLocality) {
                addrParts.push(String(loc.address.postalAddress.addressLocality));
            }
            if (loc?.address?.postalAddress?.addressCountry) {
                addrParts.push(String(loc.address.postalAddress.addressCountry));
            }
            if (addrParts.length) parts.push(addrParts.join(', '));
        }
    }

    return [...new Set(parts)];
}

function boardSlugFromApi(apiUrl: string): string | undefined {
    try {
        const segments = new URL(apiUrl).pathname.split('/').filter(Boolean);
        return segments[segments.length - 1];
    } catch {
        return undefined;
    }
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
            ashbySlug: slug,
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
    const slug = boardSlugFromApi(apiUrl);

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

            const jobs: Job[] = [];

            for (const j of rawJobs) {
                if (!j?.title) continue;
                // isListed === false: the posting exists but is not public.
                if (j.isListed === false) continue;

                const jobUrl: string | undefined =
                    typeof j.jobUrl === 'string' && j.jobUrl.startsWith('http') ? j.jobUrl : undefined;
                const id = j.id != null ? String(j.id) : undefined;
                const url = jobUrl ?? (slug && id ? `https://jobs.ashbyhq.com/${slug}/${id}` : undefined);
                if (!url) continue;

                const descriptionHtml =
                    typeof j.descriptionHtml === 'string' && j.descriptionHtml.trim()
                        ? j.descriptionHtml
                        : undefined;
                const descriptionPlain =
                    typeof j.descriptionPlain === 'string' && j.descriptionPlain.trim()
                        ? j.descriptionPlain
                        : undefined;

                const compensation = parseCompensation(j.compensation);
                const locations = formatLocations(j);

                jobs.push({
                    title: j.title,
                    url,
                    applyUrl:
                        typeof j.applyUrl === 'string' && j.applyUrl.startsWith('http') ? j.applyUrl : undefined,
                    sourceJobId: id,
                    company: company || 'Unknown Company',
                    location: locations.join('; '),
                    locations,
                    description: descriptionHtml ?? descriptionPlain ?? '',
                    descriptionFormat: descriptionHtml ? 'html' : 'text',
                    salary: formatSalary(compensation),
                    compensation,
                    postedAt: j.publishedAt ? new Date(j.publishedAt).getTime() : undefined,
                    updatedAt: j.updatedAt ? new Date(j.updatedAt).getTime() : undefined,
                    remoteMode: j.isRemote === true ? 'remote' : 'unknown',
                    source: 'ashby',
                });
            }

            return jobs;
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
