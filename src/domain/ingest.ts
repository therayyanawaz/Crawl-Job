/**
 * W07 — the storage boundary.
 *
 * One function decides whether an observed record may become a row. Every
 * ingress path (browser, HTTP/provider, API/feed) calls it, so no caller can
 * persist a record the shared contract never saw.
 *
 * Scope note: the full observation contract (remote mode, structured
 * compensation, evidence map, completeness) needs a storage migration that is
 * out of this package's scope. The fields that actually reach the `jobs` table
 * are validated here; the rest are validated when the schema lands in storage.
 */

import { z } from 'zod';
import type { PersistenceOutcome } from './outcomes.js';

const httpUrl = z.string().url().refine((v) => /^https?:\/\//i.test(v), {
    message: 'url must be absolute http(s)',
});

/** The subset of the contract that the jobs table can hold today. */
export const StorableRecordSchema = z.object({
    url: httpUrl,
    title: z.string().trim().min(1, { message: 'title is required' }),
    company: z.string().trim().min(1, { message: 'company is required' }),
    description: z.string().refine((v) => v.trim().length >= 80, {
        message: 'a vacancy needs a real description, not a stub',
    }),
    source: z.string().trim().min(1),
    platform: z.string().trim().min(1),
    scrapedAt: z.string().refine((v) => !Number.isNaN(new Date(v).getTime()), {
        message: 'scrapedAt must be an ISO timestamp',
    }),
});

export type StorableRecord = z.infer<typeof StorableRecordSchema>;

export type IngestDecision =
    | { accepted: true; record: StorableRecord }
    | { accepted: false; outcome: Extract<PersistenceOutcome, 'permanent'>; reason: string };

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/**
 * Validates a scraper record before it can be persisted.
 *
 * Rejections carry the first schema issue so callers report why a record was
 * refused instead of silently dropping it.
 */
export function decideIngestion(raw: Record<string, unknown>): IngestDecision {
    const platform = text(raw.platform).trim();
    const source = text(raw.source).trim();
    const parsed = StorableRecordSchema.safeParse({
        url: raw.url,
        title: raw.title,
        company: raw.company,
        description: raw.description,
        source: source || 'unknown',
        platform: platform || source || 'unknown',
        scrapedAt: typeof raw.scrapedAt === 'string' ? raw.scrapedAt : new Date(raw.scrapedAt as any).toISOString(),
    });

    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return {
            accepted: false,
            outcome: 'permanent',
            reason: `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        };
    }
    return { accepted: true, record: parsed.data };
}
