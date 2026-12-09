export interface HeadlessEvidence {
    /** Jobs durably stored by the API/RSS/provider tiers. */
    collected: number;
    /** Operator's own threshold; the fallback is the documented default. */
    threshold: number;
    /** Sources that answered but produced nothing are still successes. */
    sourcesFailed?: number;
    /** Explicit override, e.g. HEADLESS_ALWAYS=1. */
    force?: boolean;
}

export interface HeadlessLaunchDecision {
    shouldLaunch: boolean;
    partialCollection: boolean;
    reason: string;
    preCollectedJobs: number;
    threshold: number;
}

function sanitizeNonNegativeInt(value: unknown, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.max(0, Math.floor(value));
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed)) {
            return Math.max(0, parsed);
        }
    }
    return Math.max(1, Math.floor(fallback));
}

export function resolveHeadlessSkipThreshold(value: unknown, fallback = 25): number {
    const threshold = sanitizeNonNegativeInt(value, fallback);
    return threshold > 0 ? threshold : fallback;
}

/**
 * One fallback policy. API-first means a successful collection is trusted even
 * below the threshold; the browser is a recovery path, not a default.
 */
export function decideHeadlessLaunch(
    evidence: HeadlessEvidence | number,
    legacyThreshold = 25
): HeadlessLaunchDecision {
    const input: HeadlessEvidence =
        typeof evidence === 'number' ? { collected: evidence, threshold: legacyThreshold } : evidence;
    const collected = sanitizeNonNegativeInt(input.collected, 0);
    const threshold = resolveHeadlessSkipThreshold(input.threshold, 25);
    const failures = sanitizeNonNegativeInt(input.sourcesFailed, 0);
    const base = { preCollectedJobs: collected, threshold };

    if (input.force) {
        return { ...base, shouldLaunch: true, partialCollection: collected > 0, reason: 'forced-by-operator' };
    }
    if (collected >= threshold) {
        return { ...base, shouldLaunch: false, partialCollection: false, reason: `skip-threshold-reached (${collected} >= ${threshold})` };
    }
    if (collected === 0 && failures === 0) {
        return { ...base, shouldLaunch: true, partialCollection: false, reason: 'no-api-jobs-collected' };
    }
    if (failures === 0) {
        // Every API source answered: the collection is truthful, just small.
        return { ...base, shouldLaunch: false, partialCollection: false, reason: `api-first (${collected} < ${threshold}, no source failed)` };
    }
    return { ...base, shouldLaunch: true, partialCollection: collected > 0, reason: `partial-coverage (${collected}/${threshold}, ${failures} source(s) failed)` };
}
