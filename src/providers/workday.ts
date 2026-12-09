/**
 * src/providers/workday.ts
 *
 * Workday jobs provider — fetches from Workday CXS API.
 * Ported from career-ops/providers/workday.mjs.
 *
 * Features:
 *   - Paginated POST requests to CXS endpoint
 *   - Relative "postedOn" date parsing ("Posted Today", "Posted X Days Ago")
 *   - Max 50 pages (1,000 results cap)
 *   - SSRF-safe host validation
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const PAGE_SIZE = 20;
const MAX_PAGES = 50;
// The list endpoint has no description; a bounded number of detail pages are
// hydrated so a record can pass the ingestion contract without invention.
const MAX_DETAIL_FETCHES = 25;
const DETAIL_CONCURRENCY = 3;

const WORKDAY_RE =
    /^https:\/\/([\w-]+)\.(wd[\w-]*)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)/;

function parsePostedOn(postedOn: string): number | undefined {
    if (!postedOn) return undefined;

    const normalized = postedOn.toLowerCase().trim();

    if (normalized.includes('today')) {
        return Date.now();
    }

    const daysMatch = normalized.match(/^(\d+)\+?\s*day/);
    if (daysMatch) {
        const days = parseInt(daysMatch[1], 10);
        if (days >= 30) return undefined; // "30+ Days Ago" is unbounded
        return Date.now() - days * 86_400_000;
    }

    return undefined;
}

const provider: Provider = {
    id: 'workday',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(WORKDAY_RE);
        if (!match) return null;

        const tenant = match[1];
        const instance = match[2];
        const site = match[3];

        return {
            ...entry,
            api: `https://${tenant}.${instance}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`,
            workdayTenant: tenant,
            workdayInstance: instance,
            workdaySite: site,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const tenant = entry.workdayTenant as string;
        const instance = entry.workdayInstance as string;
        const site = entry.workdaySite as string;
        const company = (entry.name as string) || 'Unknown Company';

        if (!tenant || !instance || !site) return [];

        const apiUrl = `https://${tenant}.${instance}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`;
        const jobsBase = `https://${tenant}.${instance}.myworkdayjobs.com`;
        const jobs: Job[] = [];

        for (let page = 0; page < MAX_PAGES; page++) {
            const body = {
                limit: PAGE_SIZE,
                offset: page * PAGE_SIZE,
                searchText: '',
                appliedFacets: {},
            };

            try {
                const data = await ctx.fetchJson(apiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                } as any);

                const rawJobs: any[] = data.jobs ?? [];
                if (rawJobs.length === 0) break;

                for (const j of rawJobs) {
                    const title: string | undefined = j.title;
                    if (!title) continue;

                    const jobPath = j.externalPath ?? j.path ?? '';
                    if (!jobPath) continue;

                    jobs.push({
                        title,
                        url: `${jobsBase}${jobPath}`,
                        sourceJobId: jobPath,
                        company,
                        location: j.location ?? '',
                        locations: j.location ? [j.location] : [],
                        description: '',
                        postedAt: parsePostedOn(j.postedOn),
                        source: 'workday',
                    });
                }

                if (rawJobs.length < PAGE_SIZE) break;
            } catch {
                // A page failure stops pagination; collected postings stay.
                break;
            }
        }

        await hydrateDescriptions(jobs, apiUrl, ctx);
        return jobs;
    },
};

async function hydrateDescriptions(
    jobs: Job[],
    apiUrl: string,
    ctx: ProviderContext
): Promise<void> {
    const targets = jobs.slice(0, MAX_DETAIL_FETCHES);
    let cursor = 0;

    const workers = Array.from({ length: Math.min(DETAIL_CONCURRENCY, targets.length) }, async () => {
        while (cursor < targets.length) {
            const job = targets[cursor++];
            const detailUrl = `${apiUrl}${job.sourceJobId ?? ''}`;
            try {
                const detail = await ctx.fetchJson(detailUrl);
                const info = detail?.jobPostingInfo;
                const description = typeof info?.jobDescription === 'string' ? info.jobDescription : '';
                if (description.trim()) {
                    job.description = description;
                    job.descriptionFormat = 'html';
                }
                if (typeof info?.startDate === 'string') {
                    const start = Date.parse(info.startDate);
                    if (!Number.isNaN(start)) job.postedAt = job.postedAt ?? start;
                }
                if (typeof info?.externalUrl === 'string' && info.externalUrl.startsWith('http')) {
                    job.applyUrl = info.externalUrl;
                }
            } catch {
                // No description: the record stays incomplete instead of invented.
            }
        }
    });

    await Promise.all(workers);
}

export default provider;
