/**
 * W07 — the shared data contract.
 *
 * Three shapes, in order of increasing confidence:
 *   DiscoveryCandidate  — a link the source said exists (not proof of content)
 *   HydratedObservation — the fields we actually read, with evidence
 *   CanonicalPosting    — the normalized record we persist
 *
 * Unknown values are explicit `null`s, never empty strings or invented text.
 */

import { z } from 'zod';

const httpUrl = z.string().refine((v) => {
    try {
        const u = new URL(v);
        return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
    } catch {
        return false;
    }
}, { message: 'expected an absolute http(s) URL' });

/** Parse a date string; an unparseable value becomes null and is reported. */
export function normalizeDate(value: unknown): { value: Date | null; invalid: boolean } {
    if (value === null || value === undefined || value === '') return { value: null, invalid: false };
    const text = value instanceof Date ? value.toISOString() : String(value);
    const date = value instanceof Date ? value : new Date(text);
    if (Number.isNaN(date.getTime())) return { value: null, invalid: true };
    // Date rolls impossible days over (Feb 30 -> Mar 2). Treat a calendar date
    // that does not survive the round trip as invalid.
    const calendar = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (calendar) {
        const [y, m, d] = [Number(calendar[1]), Number(calendar[2]), Number(calendar[3])];
        if (date.getUTCFullYear() !== y || date.getUTCMonth() + 1 !== m || date.getUTCDate() !== d) {
            return { value: null, invalid: true };
        }
    }
    return { value: date, invalid: false };
}

export const DiscoveryCandidateSchema = z.object({
    source: z.string().min(1),
    sourceNamespace: z.string().min(1),
    sourceJobId: z.string().min(1),
    url: httpUrl,
    title: z.string().min(1),
    company: z.string().min(1),
    discoveredAt: z.date(),
});

export const CompensationSchema = z.object({
    annualMin: z.number().nonnegative().nullable(),
    annualMax: z.number().nonnegative().nullable(),
    currency: z.string().length(3).nullable(),
    period: z.enum(['year', 'month', 'week', 'day', 'hour', 'unknown']),
    evidence: z.string().min(1).nullable(),
});

export const HydratedObservationSchema = z.object({
    candidate: DiscoveryCandidateSchema,
    description: z.string().refine((v) => v.trim().length >= 80, {
        message: 'a vacancy needs a real description, not a stub',
    }),
    descriptionFormat: z.enum(['text', 'html']),
    applyUrl: httpUrl.nullable(),
    remoteMode: z.enum(['onsite', 'hybrid', 'remote', 'unknown']),
    locations: z.array(z.string().min(1)),
    compensation: CompensationSchema.nullable(),
    experience: z.string().min(1).nullable(),
    postedAt: z.date().nullable(),
    updatedAt: z.date().nullable(),
    /** field -> where the value came from (selector, API path, JSON key). */
    evidence: z
        .record(z.string(), z.string().min(1))
        .refine((v) => Object.keys(v).length > 0, { message: 'evidence is required' })
        .refine((v) => typeof v.description === 'string', { message: 'description evidence is required' }),
    completeness: z.number().min(0).max(1),
});

export const CanonicalPostingSchema = z.object({
    sourceNamespace: z.string().min(1),
    sourceJobId: z.string().min(1),
    title: z.string().min(1),
    company: z.string().min(1),
    url: httpUrl,
    applyUrl: httpUrl.nullable(),
    rawDescription: z.string().min(1),
    normalizedDescription: z.string().min(1),
    remoteMode: z.enum(['onsite', 'hybrid', 'remote', 'unknown']),
    locations: z.array(z.string()),
    compensation: CompensationSchema.nullable(),
    experience: z.string().nullable(),
    postedAt: z.date().nullable(),
    updatedAt: z.date().nullable(),
    firstSeenAt: z.date(),
    lastSeenAt: z.date(),
    version: z.number().int().positive(),
});

export const EvaluationOutcomeSchema = z.object({
    status: z.enum(['scored', 'skipped', 'failed']),
    score: z.number().min(0).max(100).nullable(),
    reasons: z.array(z.string()),
    model: z.string().nullable(),
    evaluatedAt: z.date(),
});

export type DiscoveryCandidate = z.infer<typeof DiscoveryCandidateSchema>;
export type HydratedObservation = z.infer<typeof HydratedObservationSchema>;
export type CanonicalPosting = z.infer<typeof CanonicalPostingSchema>;
export type EvaluationOutcome = z.infer<typeof EvaluationOutcomeSchema>;

export interface Rejection {
    index: number;
    sourceJobId: string | null;
    reason: string;
}

export interface PartitionResult<T> {
    accepted: T[];
    rejected: Rejection[];
}

/**
 * Validate a batch of observations without letting one bad record hide its
 * neighbours. Dates are normalized per record; structural defects reject only
 * that record.
 */
export function partitionObservations(records: unknown[]): PartitionResult<HydratedObservation> {
    const accepted: HydratedObservation[] = [];
    const rejected: Rejection[] = [];

    records.forEach((record, index) => {
        const shaped = shapeDates(record);
        const parsed = HydratedObservationSchema.safeParse(shaped);
        if (parsed.success) {
            accepted.push(parsed.data);
            return;
        }
        const first = parsed.error.issues[0];
        rejected.push({
            index,
            sourceJobId: readSourceJobId(record),
            reason: `${first.path.join('.') || '(root)'}: ${first.message}`,
        });
    });

    return { accepted, rejected };
}

function readSourceJobId(record: unknown): string | null {
    if (!record || typeof record !== 'object') return null;
    const candidate = (record as { candidate?: { sourceJobId?: unknown } }).candidate;
    return typeof candidate?.sourceJobId === 'string' ? candidate.sourceJobId : null;
}

/** Replace unparseable dates with null, and rewrite strings to Date objects. */
function shapeDates(record: unknown): unknown {
    if (!record || typeof record !== 'object') return record;
    const next: Record<string, unknown> = { ...(record as Record<string, unknown>) };
    for (const key of ['postedAt', 'updatedAt']) {
        const normalized = normalizeDate(next[key]);
        next[key] = normalized.value;
    }
    const candidate = next.candidate;
    if (candidate && typeof candidate === 'object') {
        const c = { ...(candidate as Record<string, unknown>) };
        const discovered = normalizeDate(c.discoveredAt);
        c.discoveredAt = discovered.value;
        next.candidate = c;
    }
    return next;
}
