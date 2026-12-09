/**
 * src/providers/remotive.ts
 *
 * Remotive jobs provider — fetches from remotive.com/api/remote-jobs.
 * Ported from career-ops/providers/remotive.mjs.
 *
 * Returns the full feed of remote jobs for filtering.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const FEED_URL = 'https://remotive.com/api/remote-jobs';

const provider: Provider = {
    id: 'remotive',

    detect(entry: ProviderEntry): ProviderEntry | null {
        if (entry.provider === 'remotive') return { ...entry };
        return null;
    },

    async fetch(_entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const data = await ctx.fetchJson(FEED_URL) as any;
        const jobs: any[] = data.jobs ?? [];
        if (!Array.isArray(jobs)) return [];

        return jobs
            .filter((j: any) => j.title && j.url)
            .map((j: any) => ({
                title: j.title,
                url: j.url,
                sourceJobId: j.id != null ? String(j.id) : undefined,
                company: j.company_name ?? '',
                location: j.candidate_required_location ?? 'Remote',
                locations: j.candidate_required_location ? [j.candidate_required_location] : ['Remote'],
                description: j.description ?? '',
                descriptionFormat: 'html' as const,
                remoteMode: 'remote' as const,
                postedAt: j.publication_date
                    ? new Date(j.publication_date).getTime()
                    : undefined,
                salary: j.salary ?? '',
                jobType: j.job_type ?? '',
                source: 'remotive',
            }));
    },
};

export default provider;
