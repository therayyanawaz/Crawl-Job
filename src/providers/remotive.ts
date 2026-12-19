/**
 * src/providers/remotive.ts
 *
 * Remotive jobs provider — fetches from remotive.com/api/remote-jobs.
 * The public API returns an object containing the jobs array.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';
import {
    feedJobId, feedNonblankString, feedPostingUrl, feedRecord, feedString, feedTimestamp, mapFeedRows,
} from './_feedRows.js';

const FEED_URL = 'https://remotive.com/api/remote-jobs';

const provider: Provider = {
    id: 'remotive',

    detect(entry: ProviderEntry): ProviderEntry | null {
        if (entry.provider === 'remotive') return { ...entry };
        return null;
    },

    async fetch(_entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const jobs = feedRecord(await ctx.fetchJson(FEED_URL))?.jobs;
        if (!Array.isArray(jobs)) {
            throw new Error('Remotive response did not contain a jobs array');
        }

        return mapFeedRows('Remotive', jobs, row => {
            const title = feedNonblankString(row.title);
            const url = feedPostingUrl(row.url);
            if (!title || !url) return undefined;

            const location = feedString(row.candidate_required_location) ?? 'Remote';
            return {
                title,
                url,
                sourceJobId: feedJobId(row.id),
                company: feedString(row.company_name) ?? '',
                location,
                locations: [location || 'Remote'],
                description: feedString(row.description) ?? '',
                descriptionFormat: 'html',
                remoteMode: 'remote',
                postedAt: feedTimestamp(row.publication_date),
                salary: feedString(row.salary) ?? '',
                jobType: feedString(row.job_type) ?? '',
                source: 'remotive',
            };
        });
    },
};

export default provider;
