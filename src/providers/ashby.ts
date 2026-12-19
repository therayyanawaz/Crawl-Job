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

function postingId(value: unknown): string | undefined {
    if (typeof value === 'string') return value.trim() || undefined;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return undefined;
}

function parseHttpUrl(value: unknown): string | undefined {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return undefined;
    try {
        return new URL(value).href;
    } catch {
        return undefined;
    }
}

function fallbackPostingUrl(slug: string | undefined, id: string | undefined): string | undefined {
    if (!slug || !id || id === '.' || id === '..') return undefined;
    try {
        return `https://jobs.ashbyhq.com/${slug}/${encodeURIComponent(id)}`;
    } catch {
        // A malformed id cannot identify a posting.
        return undefined;
    }
}

function parseOptionalTimestamp(value: unknown): number | undefined {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : undefined;
}

function parseAshbyResponse(data: any, company: string, slug: string | undefined): Job[] {
    if (!Array.isArray(data?.jobs)) {
        throw new Error('Ashby response did not contain a jobs array');
    }

    const jobs: Job[] = [];
    let sawUnusablePosting = false;

    for (const j of data.jobs) {
        // An explicitly unlisted posting is not a malformed public posting.
        if (j?.isListed === false) continue;

        const title = j?.title;
        const id = postingId(j?.id);
        const url = parseHttpUrl(j?.jobUrl) ?? fallbackPostingUrl(slug, id);
        if (typeof title !== 'string' || !title.trim() || !url) {
            sawUnusablePosting = true;
            continue;
        }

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
            title,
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
            postedAt: parseOptionalTimestamp(j.publishedAt),
            updatedAt: parseOptionalTimestamp(j.updatedAt),
            remoteMode: j.isRemote === true ? 'remote' : 'unknown',
            source: 'ashby',
        });
    }

    if (jobs.length === 0 && sawUnusablePosting) {
        throw new Error('Ashby response contained public or unknown postings but none had a usable title and posting URL');
    }
    return jobs;
}

async function fetchAshbyJobs(
    apiUrl: string,
    company: string,
    ctx: ProviderContext
): Promise<Job[]> {
    let data: any;
    for (let attempt = 0; ; attempt++) {
        if (attempt > 0) {
            const backoff = Math.pow(2, attempt) * 1000 + Math.random() * 2000;
            await new Promise(r => setTimeout(r, backoff));
        }

        try {
            data = await ctx.fetchJson(apiUrl, { timeoutMs: ASHBY_TIMEOUT_MS });
            break;
        } catch (err: any) {
            // Retry transport timeouts and 5xx as before, not response shape errors.
            if (attempt >= ASHBY_RETRIES
                || (!err.message?.includes('timeout') && !err.message?.includes('500'))) {
                throw err;
            }
        }
    }

    return parseAshbyResponse(data, company, boardSlugFromApi(apiUrl));
}

export default provider;
