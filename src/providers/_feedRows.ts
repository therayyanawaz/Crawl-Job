import type { Job } from './_types.js';

export type FeedRow = Record<string, unknown>;

export function feedRecord(value: unknown): FeedRow | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as FeedRow
        : undefined;
}

export function feedString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

export function feedNonblankString(value: unknown): string | undefined {
    return feedString(value)?.trim() || undefined;
}

export function feedPostingUrl(value: unknown): string | undefined {
    const url = feedNonblankString(value);
    if (!url || !/^https?:\/\//i.test(url)) return undefined;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return url;
    } catch {
        // Relative and malformed links cannot be stored as posting URLs.
    }
    return undefined;
}

export function feedJobId(value: unknown): string | undefined {
    return typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : feedNonblankString(value);
}

export function feedTimestamp(value: unknown): number | undefined {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : undefined;
}

export function mapFeedRows(
    sourceName: string,
    rows: unknown[],
    mapRow: (row: FeedRow) => Job | undefined,
): Job[] {
    const jobs: Job[] = [];
    for (const value of rows) {
        const row = feedRecord(value);
        if (!row) continue;
        const job = mapRow(row);
        if (job) jobs.push(job);
    }

    if (rows.length > 0 && jobs.length === 0) {
        throw new Error(sourceName + ' response contained postings but none had a usable title and posting URL');
    }
    return jobs;
}
