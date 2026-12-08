/**
 * W07 — the storage boundary.
 *
 * One function decides whether an observed record may become a row. Every
 * ingress path (browser, HTTP/provider, API/feed) calls it, so no caller can
 * persist a record the shared contract never saw.
 *
 * The contract validated here is the full HydratedObservationSchema. Fields the
 * table cannot hold yet are carried in the canonical posting and written to the
 * contract columns added by migration 0003.
 */

import { HydratedObservationSchema, type HydratedObservation } from './jobSchema.js';
import type { PersistenceOutcome } from './outcomes.js';

export type IngestDecision =
    | { accepted: true; observation: HydratedObservation }
    | { accepted: false; outcome: Extract<PersistenceOutcome, 'permanent'>; reason: string };

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/**
 * Adapts a loosely-typed scraper record to the shared contract and validates
 * it. A rejection names the first failing field so callers report why a record
 * was refused instead of dropping it silently.
 */
export function decideIngestion(raw: Record<string, unknown>): IngestDecision {
    const platform = text(raw.platform).trim();
    const source = text(raw.source).trim() || platform || 'unknown';
    const namespace = platform || source;
    const url = text(raw.url).trim();
    const observedAt = text(raw.scrapedAt) ? new Date(text(raw.scrapedAt)) : new Date();
    const description = text(raw.description);

    const candidate = {
        source,
        sourceNamespace: namespace,
        sourceJobId: text(raw.platformJobId).trim() || url,
        url,
        title: text(raw.title).trim(),
        company: text(raw.company).trim(),
        discoveredAt: Number.isNaN(observedAt.getTime()) ? new Date() : observedAt,
    };

    const postedAt = text(raw.postedDate) ? new Date(text(raw.postedDate)) : null;
    const locations = Array.isArray(raw.locations)
        ? raw.locations.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        : text(raw.location).trim()
            ? [text(raw.location).trim()]
            : [];

    const parsed = HydratedObservationSchema.safeParse({
        candidate,
        description,
        descriptionFormat: raw.descriptionFormat === 'html' ? 'html' : 'text',
        applyUrl: text(raw.applyUrl).trim() || null,
        remoteMode: ['onsite', 'hybrid', 'remote'].includes(text(raw.remoteMode)) ? text(raw.remoteMode) : 'unknown',
        locations,
        compensation: normalizeCompensation(raw),
        experience: text(raw.experience).trim() || null,
        postedAt: postedAt && !Number.isNaN(postedAt.getTime()) ? postedAt : null,
        updatedAt: null,
        evidence: normalizeEvidence(raw, description),
        completeness: typeof raw.completeness === 'number' ? raw.completeness : 1,
    });

    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return {
            accepted: false,
            outcome: 'permanent',
            reason: `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        };
    }
    return { accepted: true, observation: parsed.data };
}

function normalizeCompensation(raw: Record<string, unknown>) {
    const comp = raw.compensation;
    if (!comp || typeof comp !== 'object') return null;
    const c = comp as Record<string, unknown>;
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
        annualMin: num(c.annualMin),
        annualMax: num(c.annualMax),
        currency: typeof c.currency === 'string' && c.currency.length === 3 ? c.currency : null,
        period: ['year', 'month', 'week', 'day', 'hour', 'unknown'].includes(text(c.period)) ? (c.period as string) : 'unknown',
        evidence: typeof c.evidence === 'string' && c.evidence.trim() ? c.evidence : null,
    };
}

function normalizeEvidence(raw: Record<string, unknown>, description: string): Record<string, string> {
    const supplied = raw.evidence && typeof raw.evidence === 'object' ? (raw.evidence as Record<string, unknown>) : {};
    const evidence: Record<string, string> = {};
    for (const [key, value] of Object.entries(supplied)) {
        if (typeof value === 'string' && value.trim()) evidence[key] = value;
    }
    if (!evidence.description) {
        // The adapter handed us the description directly: record that provenance.
        evidence.description = description.trim() ? 'adapter:description' : 'missing';
    }
    return evidence;
}
