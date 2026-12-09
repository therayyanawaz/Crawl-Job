/**
 * W36 — liveness evidence policy.
 *
 * Every decision here answers one question: does this observation prove the
 * posting is closed? Anything that only proves the request was awkward — a
 * challenge page, a rate limit, a board that redirected to its index, a page
 * that now describes a different job — is 'uncertain', and uncertainty never
 * closes a record. The pieces live here, pure and testable, so the checker
 * cannot drift from the policy by accident.
 */

import type { LivenessStatus } from './livenessChecker.js';

// ─── Identity of the posting ─────────────────────────────────────────────────

const STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'job', 'jobs', 'role', 'position', 'apply', 'now',
    'hiring', 'career', 'careers', 'opportunity', 'opening', 'we', 'are', 'our',
    'senior', 'junior', 'lead', 'staff', 'principal', 'mid', 'level', 'remote',
    'full', 'time', 'part', 'contract', 'intern', 'at', 'of', 'in', 'to', 'a', 'an',
]);

export function identityTokens(text: string): string[] {
    return String(text ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9+#. ]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export interface IdentityInput {
    expectedTitle?: string | null;
    expectedCompany?: string | null;
    pageTitle: string;
    bodyText: string;
    requestedUrl: string;
    finalUrl: string;
}

export interface IdentityVerdict {
    verdict: 'same' | 'different' | 'unknown';
    reason: string;
}

export function normalizePath(url: string): string {
    try {
        const u = new URL(url);
        return (u.pathname + u.search).toLowerCase();
    } catch {
        return '';
    }
}

/**
 * A job posting that redirects to the board's index or search page is not a
 * closed posting — it is a page that no longer says anything about the job.
 */
export function isBoardIndexUrl(finalUrl: string): boolean {
    const u = normalizePath(finalUrl);
    if (!u) return false;
    const path = u.split('?')[0];
    if (path === '/' || path === '') return true;
    return /^\/(jobs?|careers?|search|positions|openings|opportunities)\/?$/.test(path)
        || /[?&](q|query|search|keywords)=/.test(u)
        || /\/(search|jobs)\?/.test(u);
}

export function checkIdentity(input: IdentityInput): IdentityVerdict {
    const titleTokens = identityTokens(input.expectedTitle ?? '');
    const haystack = `${input.pageTitle} ${input.bodyText}`.toLowerCase();

    if (isBoardIndexUrl(input.finalUrl) && normalizePath(input.finalUrl) !== normalizePath(input.requestedUrl)) {
        return { verdict: 'different', reason: 'the request redirected to a board index or search page' };
    }

    if (titleTokens.length === 0) {
        return { verdict: 'unknown', reason: 'no expected title was supplied, so identity cannot be checked' };
    }

    const hits = titleTokens.filter((t) => haystack.includes(t));
    const coverage = hits.length / titleTokens.length;
    if (coverage >= 0.6) {
        return { verdict: 'same', reason: `page still names ${hits.length}/${titleTokens.length} title tokens` };
    }
    if (coverage === 0 && identityTokens(input.bodyText).length > 0) {
        return { verdict: 'different', reason: 'none of the posting title tokens appear on the page' };
    }
    return { verdict: 'unknown', reason: `only ${hits.length}/${titleTokens.length} title tokens matched` };
}

/**
 * Turns a raw observation into the status that gets stored. A page that loads
 * but describes a different job is `uncertain`, never `live` and never
 * `expired`: we did not see the posting, and we did not see it close.
 */
export function applyIdentityToVerdict(
    base: { status: LivenessStatus; reason: string; statusCode: number | null },
    identity: IdentityVerdict,
): { status: LivenessStatus; reason: string; statusCode: number | null } {
    if (base.status !== 'live') return base;
    if (identity.verdict === 'same') return base;
    return {
        status: 'uncertain',
        reason: `Live-looking page rejected: ${identity.reason}`,
        statusCode: base.statusCode,
    };
}

// ─── Retry scheduling ────────────────────────────────────────────────────────

/**
 * Transient verdicts are retried soon; a settled verdict is not rechecked for
 * weeks. A single failed request must never wait the full weekly window.
 */
export function retrySchedule(status: LivenessStatus, attempt: number = 1): { nextCheckInHours: number; why: string } {
    const n = Math.max(1, Math.floor(attempt));
    switch (status) {
        case 'rate_limited':
        case 'unavailable': {
            const hours = 1 * 2 ** (n - 1);
            return { nextCheckInHours: Math.min(hours, 12), why: `transient (${status}), attempt ${n}` };
        }
        case 'bot_challenge':
            return { nextCheckInHours: Math.min(6 * 2 ** (n - 1), 48), why: `challenge, attempt ${n}, backing off` };
        case 'uncertain':
            return { nextCheckInHours: Math.min(12 * n, 72), why: `inconclusive, attempt ${n}` };
        case 'live':
            return { nextCheckInHours: 24 * 14, why: 'live — normal recheck window' };
        case 'expired':
            return { nextCheckInHours: 24 * 30, why: 'closed — recheck rarely, reopening stays possible' };
        default:
            return { nextCheckInHours: 24 * 7, why: 'default window' };
    }
}

/**
 * How many consecutive failures a row has accumulated, so the backoff grows.
 */
export function nextAttempt(previousStatus: LivenessStatus | null, newStatus: LivenessStatus): number {
    const transient = (s: LivenessStatus | null) =>
        s === 'rate_limited' || s === 'unavailable' || s === 'bot_challenge' || s === 'uncertain';
    if (!previousStatus) return 1;
    if (transient(previousStatus) && transient(newStatus)) return 2;
    return 1;
}

// ─── Report freshness ────────────────────────────────────────────────────────

export interface CoverageRow {
    liveness_status: string | null;
    last_verified_at: string | Date | null;
}

export interface CoverageSummary {
    total: number;
    verified: number;
    neverVerified: number;
    staleOlderThan7Days: number;
    coveragePercent: number;
    oldestVerifiedAt: string | null;
    freshestVerifiedAt: string | null;
    /** Plain sentence the CLI prints so a sample is never read as a full sweep. */
    statement: string;
}

const DAY_MS = 86_400_000;

export function summarizeCoverage(rows: CoverageRow[], now: number = Date.now()): CoverageSummary {
    let verified = 0;
    let stale = 0;
    let oldest: number | null = null;
    let freshest: number | null = null;

    for (const row of rows) {
        const ts = row.last_verified_at ? new Date(row.last_verified_at).getTime() : NaN;
        if (!Number.isFinite(ts)) continue;
        verified++;
        if (now - ts > 7 * DAY_MS) stale++;
        if (oldest === null || ts < oldest) oldest = ts;
        if (freshest === null || ts > freshest) freshest = ts;
    }

    const total = rows.length;
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(0, 10));
    const coveragePercent = total === 0 ? 0 : Math.round((verified / total) * 1000) / 10;

    const statement = total === 0
        ? 'No jobs stored, so nothing has been verified.'
        : `${verified} of ${total} stored job(s) have been verified at some point ` +
          `(${coveragePercent}%); ${total - verified} never, ${stale} older than 7 days. ` +
          'A re-verify run checks a batch, not the whole corpus.';

    return {
        total,
        verified,
        neverVerified: total - verified,
        staleOlderThan7Days: stale,
        coveragePercent,
        oldestVerifiedAt: iso(oldest),
        freshestVerifiedAt: iso(freshest),
        statement,
    };
}
