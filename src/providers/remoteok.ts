/**
 * src/providers/remoteok.ts
 *
 * RemoteOK jobs provider — fetches from remoteok.com/api.
 * Ported from career-ops/providers/remoteok.mjs.
 *
 * Returns latest ~100 remote postings as a JSON array.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const FEED_URL = 'https://remoteok.com/api';

const provider: Provider = {
    id: 'remoteok',

    detect(entry: ProviderEntry): ProviderEntry | null {
        // An aggregate feed is never selected from a company display name: a
        // company called "Remote Tools" with a Workable URL must stay Workable.
        if (entry.provider === 'remoteok') return { ...entry };
        return null;
    },

    async fetch(_entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const data: any[] = await ctx.fetchJson(FEED_URL);
        if (!Array.isArray(data)) return [];

        // First item is usually metadata — skip it
        const jobsData = data[0]?.slug ? data : data.slice(1);

        return jobsData
            .filter((j: any) => (j.title || j.position) && j.url)
            .map((j: any) => ({
                title: j.title ?? j.position ?? '',
                url: j.url,
                applyUrl:
                    typeof j.apply_url === 'string' && j.apply_url.startsWith('http') ? j.apply_url : undefined,
                sourceJobId: j.id != null ? String(j.id) : j.slug != null ? String(j.slug) : undefined,
                company: j.company ?? '',
                location: j.location ?? 'Remote',
                locations: j.location ? [j.location] : ['Remote'],
                description: j.description ?? '',
                descriptionFormat: 'html' as const,
                postedAt: j.epoch ? j.epoch * 1000 : j.date ? new Date(j.date).getTime() : undefined,
                source: 'remoteok',
            }));
    },
};

export default provider;
