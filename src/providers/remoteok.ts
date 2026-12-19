/**
 * src/providers/remoteok.ts
 *
 * RemoteOK jobs provider — fetches from remoteok.com/api.
 * The array may start with a legal notice before the postings.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';
import {
    feedJobId, feedNonblankString, feedPostingUrl, feedRecord, feedString, feedTimestamp, mapFeedRows,
} from './_feedRows.js';

const FEED_URL = 'https://remoteok.com/api';
const POSTING_KEYS = ['title', 'position', 'url', 'id', 'slug', 'apply_url'];

function isLegalHeader(value: unknown): boolean {
    const row = feedRecord(value);
    return !!row && !!feedNonblankString(row.legal) && !POSTING_KEYS.some(key => Object.hasOwn(row, key));
}

function epochTimestamp(value: unknown): number | undefined {
    if (typeof value === 'number') return feedTimestamp(value * 1000);
    const text = feedNonblankString(value);
    return text ? feedTimestamp(Number(text) * 1000) : undefined;
}

const provider: Provider = {
    id: 'remoteok',

    detect(entry: ProviderEntry): ProviderEntry | null {
        // An aggregate feed is never selected from a company display name: a
        // company called "Remote Tools" with a Workable URL must stay Workable.
        if (entry.provider === 'remoteok') return { ...entry };
        return null;
    },

    async fetch(_entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const data: unknown = await ctx.fetchJson(FEED_URL);
        if (!Array.isArray(data)) {
            throw new Error('RemoteOK response was not an array');
        }

        const rows = isLegalHeader(data[0]) ? data.slice(1) : data;
        return mapFeedRows('RemoteOK', rows, row => {
            const title = feedNonblankString(row.title) ?? feedNonblankString(row.position);
            const url = feedPostingUrl(row.url);
            if (!title || !url) return undefined;

            const location = feedString(row.location) ?? 'Remote';
            return {
                title,
                url,
                applyUrl: feedPostingUrl(row.apply_url),
                sourceJobId: feedJobId(row.id) ?? feedJobId(row.slug),
                company: feedString(row.company) ?? '',
                location,
                locations: [location || 'Remote'],
                description: feedString(row.description) ?? '',
                descriptionFormat: 'html',
                postedAt: epochTimestamp(row.epoch) ?? feedTimestamp(row.date),
                source: 'remoteok',
            };
        });
    },
};

export default provider;
