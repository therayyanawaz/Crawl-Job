/**
 * src/providers/workingnomads.ts
 *
 * Working Nomads jobs provider — fetches from workingnomads.com/api/exposed_jobs/.
 * The endpoint returns an array of postings.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';
import {
    feedJobId, feedNonblankString, feedPostingUrl, feedString, feedTimestamp, mapFeedRows,
} from './_feedRows.js';

const FEED_URL = 'https://www.workingnomads.com/api/exposed_jobs/';
const WORKINGNOMADS_TIMEOUT_MS = 15_000;
const WORKINGNOMADS_RETRIES = 2;

async function fetchPayload(ctx: ProviderContext): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
        if (attempt > 0) {
            const backoff = Math.pow(2, attempt) * 1000 + Math.random() * 2000;
            await new Promise(resolve => setTimeout(resolve, backoff));
        }

        try {
            return await ctx.fetchJson(FEED_URL, { timeoutMs: WORKINGNOMADS_TIMEOUT_MS });
        } catch (error: any) {
            if (attempt >= WORKINGNOMADS_RETRIES || !/aborted|timeout|500/.test(error?.message ?? '')) {
                throw error;
            }
        }
    }
}

const provider: Provider = {
    id: 'workingnomads',

    detect(entry: ProviderEntry): ProviderEntry | null {
        if (entry.provider === 'workingnomads') return { ...entry };
        return null;
    },

    async fetch(_entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const data = await fetchPayload(ctx);
        if (!Array.isArray(data)) {
            throw new Error('Working Nomads response was not an array');
        }

        return mapFeedRows('Working Nomads', data, row => {
            const title = feedNonblankString(row.title);
            const url = feedPostingUrl(row.url);
            if (!title || !url) return undefined;

            const location = feedString(row.location) ?? 'Remote';
            return {
                title,
                url,
                sourceJobId: feedJobId(row.id),
                company: feedString(row.company) ?? feedString(row.company_name) ?? '',
                location,
                locations: [location || 'Remote'],
                description: feedString(row.description) ?? '',
                descriptionFormat: 'html',
                remoteMode: 'remote',
                postedAt: feedTimestamp(row.published_at) ?? feedTimestamp(row.pub_date),
                source: 'workingnomads',
            };
        });
    },
};

export default provider;
