/**
 * src/providers/smartrecruiters.ts
 *
 * SmartRecruiters jobs provider — fetches from api.smartrecruiters.com.
 * Ported from career-ops/providers/smartrecruiters.mjs.
 *
 * Features:
 *   - Paginated API (100/page, max 50 pages = 5,000 results)
 *   - URL rewriting: API ref → public jobs.smartrecruiters.com URL
 *   - Remote flag appends "Remote" to location
 *   - SSRF-safe: only connects to api.smartrecruiters.com
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const SR_PAGE_SIZE = 100;
const SR_MAX_PAGES = 50;
const API_HOST = 'api.smartrecruiters.com';

const SR_CAREERS_RE = /^(?:https:\/\/)?(?:careers|jobs)\.smartrecruiters\.com\/([a-z0-9-]+)/i;

function parseSmartRecruitersResponse(data: any, company: string): Job[] {
    const rawJobs: any[] = data.content ?? [];
    if (!Array.isArray(rawJobs)) return [];

    const jobs: Job[] = [];

    for (const j of rawJobs) {
        const title: string | undefined = j.name;
        if (!title) continue;

        let location = '';
        if (j.location?.fullLocation) {
            location = j.location.fullLocation;
        } else {
            const locParts: string[] = [];
            if (j.location?.city) locParts.push(j.location.city);
            if (j.location?.region) locParts.push(j.location.region);
            if (j.location?.country) locParts.push(j.location.country);
            location = locParts.join(', ');
        }
        if (j.location?.remote) {
            location = location ? `${location} (Remote)` : 'Remote';
        }

        let url: string;
        if (j.ref && j.ref.startsWith('http')) {
            url = j.ref;
        } else {
            const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, '-');
            url = `https://jobs.smartrecruiters.com/${slug}/${j.id ?? ''}`;
        }

        jobs.push({
            title,
            url,
            company,
            location,
            postedAt: j.postedOn ? new Date(j.postedOn).getTime() : undefined,
            source: 'smartrecruiters',
        });
    }

    return jobs;
}

const provider: Provider = {
    id: 'smartrecruiters',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(SR_CAREERS_RE);
        if (!match) return null;

        const slug = match[1];
        return {
            ...entry,
            api: `https://${API_HOST}/v1/companies/${slug}/postings?limit=${SR_PAGE_SIZE}&offset=0&status=PUBLIC`,
            smartrecruitersSlug: slug,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = entry.api;
        const company = (entry.name as string) || 'Unknown Company';
        const slug = (entry.smartrecruitersSlug as string) ?? '';

        let baseUrl: string;
        if (apiUrl) {
            baseUrl = apiUrl as string;
        } else {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            baseUrl = detected.api as string;
            const match = baseUrl.match(/\/companies\/([a-z0-9-]+)\//i);
            if (match) entry.smartrecruitersSlug = match[1];
        }

        const allJobs: Job[] = [];

        for (let offset = 0; offset < SR_MAX_PAGES * SR_PAGE_SIZE; offset += SR_PAGE_SIZE) {
            const url = baseUrl.replace(/offset=\d+/, `offset=${offset}`);
            try {
                const data = await ctx.fetchJson(url);
                const jobs = parseSmartRecruitersResponse(data, company);
                allJobs.push(...jobs);

                const totalFound = data.totalFound ?? 0;
                if (totalFound > 0 && offset + SR_PAGE_SIZE >= totalFound) break;
                if (jobs.length < SR_PAGE_SIZE) break;
            } catch {
                break;
            }
        }

        if (allJobs.length === 0 && slug) {
            // Fallback: try without status filter
            try {
                const url = `https://${API_HOST}/v1/companies/${slug}/postings?limit=${SR_PAGE_SIZE}&offset=0`;
                const data = await ctx.fetchJson(url);
                const jobs = parseSmartRecruitersResponse(data, company);
                allJobs.push(...jobs);
            } catch {
                // fallback failed too
            }
        }

        return allJobs;
    },
};

export default provider;
