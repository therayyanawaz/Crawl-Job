/**
 * W08 — conservative, source-aware identity.
 *
 * Order of trust:
 *   1. the source's own namespace + job id
 *   2. the canonical (cleaned) posting URL
 *   3. title+company+location content key — a *candidate*, never an automatic merge
 *
 * Two postings from different companies never share a content key, and a
 * content match alone is never enough to overwrite a stored record.
 */

import { createHash } from 'node:crypto';

export type IdentityBasis = 'source_id' | 'canonical_url' | 'content';
export type IdentityConfidence = 'exact' | 'strong' | 'weak';

export interface Identity {
    key: string;
    basis: IdentityBasis;
    confidence: IdentityConfidence;
}

export interface IdentityInput {
    source: string;
    sourceJobId?: string | null;
    url: string;
    title: string;
    company: string;
    location?: string | null;
}

const TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'gh_src', 'lever-source', 'source', 'ref', 'referrer', 'fbclid', 'gclid',
    'mc_cid', 'mc_eid', 'trk', 'trackingid',
]);

/** Clean a URL for comparison; returns null when it is not absolute http(s). */
export function canonicalizeUrl(raw: string): string | null {
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    for (const param of [...url.searchParams.keys()]) {
        if (TRACKING_PARAMS.has(param.toLowerCase())) url.searchParams.delete(param);
    }
    url.hostname = url.hostname.toLowerCase();
    url.protocol = 'https:';
    if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
        url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.toString();
}

export function normalizeCompany(company: string): string {
    return company
        .toLowerCase()
        .replace(/\b(private|pvt\.?|limited|ltd\.?|inc\.?|llc|corp\.?)\b/g, ' ')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function normalizeTitle(title: string): string {
    return title
        .toLowerCase()
        .replace(/\([^)]*\)/g, ' ')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function sha(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export function buildIdentity(input: IdentityInput): Identity {
    const source = input.source.trim().toLowerCase();
    const sourceId = input.sourceJobId?.trim();
    if (sourceId) {
        return { key: `src:${source}:${sourceId}`, basis: 'source_id', confidence: 'exact' };
    }

    const canonical = canonicalizeUrl(input.url);
    if (canonical) {
        return { key: `url:${sha(canonical)}`, basis: 'canonical_url', confidence: 'strong' };
    }

    const company = normalizeCompany(input.company);
    const title = normalizeTitle(input.title);
    const location = normalizeCompany(input.location ?? '');
    return {
        key: `content:${sha(`${title}|${company}|${location}`)}`,
        basis: 'content',
        confidence: 'weak',
    };
}

/**
 * A merge may only replace fields of a stored record when the key is exact or
 * strong. A weak content match is a lead for review, not an overwrite.
 */
export function isMergeSafe(identity: Identity): boolean {
    return identity.confidence === 'exact' || identity.confidence === 'strong';
}

/**
 * Builds the identity from a raw record as the ingress paths see it.
 *
 * Uses the platform's own id when the adapter exposed one, then the canonical
 * URL. The content fallback stays weak on purpose: a same-company relist with a
 * new title must not be merged by default.
 */
export function identityForRecord(record: {
    platform?: unknown;
    source?: unknown;
    platformJobId?: unknown;
    url?: unknown;
    title?: unknown;
    company?: unknown;
    location?: unknown;
}): Identity {
    const str = (value: unknown): string => (typeof value === 'string' ? value : '');
    return buildIdentity({
        source: str(record.platform) || str(record.source) || 'unknown',
        sourceJobId: str(record.platformJobId) || null,
        url: str(record.url),
        title: str(record.title),
        company: str(record.company),
        location: str(record.location) || null,
    });
}

/**
 * True when two records refer to the same vacancy under a merge-safe basis.
 *
 * A weak content match returns false: partial agreement is a review lead, not
 * an identity.
 */
export function isSameVacancy(
    a: Parameters<typeof identityForRecord>[0],
    b: Parameters<typeof identityForRecord>[0]
): boolean {
    const first = identityForRecord(a);
    const second = identityForRecord(b);
    return first.key === second.key && isMergeSafe(first) && isMergeSafe(second);
}
