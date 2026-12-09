/**
 * src/providers/workingnomads.ts
 *
 * Working Nomads jobs provider — fetches from workingnomads.com/api/exposed_jobs/.
 * Ported from career-ops/providers/workingnomads.mjs.
 *
 * Returns exposed remote job postings for filtering.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const FEED_URL = 'https://www.workingnomads.com/api/exposed_jobs/';
const WORKINGNOMADS_TIMEOUT_MS = 15_000;
const WORKINGNOMADS_RETRIES = 2;

const provider: Provider = {
    id: 'workingnomads',

    detect(entry: ProviderEntry): ProviderEntry | null {
        if (entry.provider === 'workingnomads') return { ...entry };
        return null;
    },

    async fetch(_entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        let lastError: Error | null = null;

        for (let attempt = 0; attempt <= WORKINGNOMADS_RETRIES; attempt++) {
            try {
                if (attempt > 0) {
                    const backoff = Math.pow(2, attempt) * 1000 + Math.random() * 2000;
                    await new Promise(r => setTimeout(r, backoff));
                }

                const data: any[] = await ctx.fetchJson(FEED_URL, {
                    timeoutMs: WORKINGNOMADS_TIMEOUT_MS,
                });

                if (!Array.isArray(data)) return [];

                return data
                    .filter((j: any) => j.title && j.url)
                    .map((j: any) => ({
                        title: j.title,
                        url: j.url,
                        sourceJobId: j.id != null ? String(j.id) : undefined,
                        company: j.company ?? j.company_name ?? '',
                        location: j.location ?? 'Remote',
                        locations: j.location ? [j.location] : ['Remote'],
                        description: j.description ?? '',
                        descriptionFormat: 'html' as const,
                        remoteMode: 'remote' as const,
                        postedAt: j.published_at
                            ? new Date(j.published_at).getTime()
                            : j.pub_date
                                ? new Date(j.pub_date).getTime()
                                : undefined,
                        source: 'workingnomads',
                    }));
            } catch (err: any) {
                lastError = err;
                // Retry on timeouts, aborts, and server errors
                if (!err.message?.includes('aborted') && !err.message?.includes('timeout') && !err.message?.includes('500')) {
                    throw err;
                }
            }
        }

        throw lastError ?? new Error('Working Nomads fetch failed after retries');
    },
};

export default provider;
