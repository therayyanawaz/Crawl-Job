/**
 * src/providers/lever.ts
 *
 * Lever jobs provider — fetches from api.lever.co/v0/postings.
 * Ported from career-ops/providers/lever.mjs.
 *
 * Features:
 *   - Auto-detection from jobs.lever.co/<slug> URL
 *   - Full descriptions returned in list endpoint (no per-job fetch needed)
 *   - SSRF-safe host validation
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const LEVER_API_RE = /^https:\/\/(?:jobs|careers)\.lever\.co\/([a-z0-9-]+)/;

const provider: Provider = {
    id: 'lever',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(LEVER_API_RE);
        if (!match) return null;

        const slug = match[1];
        return {
            ...entry,
            api: `https://api.lever.co/v0/postings/${slug}?mode=json`,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = entry.api;
        if (!apiUrl) {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            return fetchLeverJobs(detected.api as string, entry.name as string, ctx);
        }
        return fetchLeverJobs(apiUrl as string, entry.name as string, ctx);
    },
};

async function fetchLeverJobs(
    apiUrl: string,
    company: string,
    ctx: ProviderContext
): Promise<Job[]> {
    const jobs = await ctx.fetchJson(apiUrl);

    if (!Array.isArray(jobs)) return [];

    return jobs
        .filter((j: any) => j.text && j.hostedUrl)
        .map((j: any) => ({
            title: j.text,
            url: j.hostedUrl,
            company: company || j.categories?.team || 'Unknown Company',
            location: j.categories?.location ?? '',
            description: j.descriptionPlain ?? '',
            postedAt: j.createdAt ? new Date(j.createdAt).getTime() : undefined,
            source: 'lever',
        }));
}

export default provider;
