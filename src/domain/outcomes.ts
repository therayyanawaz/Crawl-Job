/**
 * W07 — shared outcome vocabulary.
 *
 * Every consumer (crawler, ingestion, reports, health) speaks these states.
 * "Zero results" is never conflated with "failed".
 */

export type SourceOutcome =
    | 'completed'
    | 'completed_empty'
    | 'partial'
    | 'blocked'
    | 'rate_limited'
    | 'misconfigured'
    | 'failed';

export type PersistenceOutcome =
    | 'inserted'
    | 'updated'
    | 'already_present'
    | 'retryable'
    | 'permanent';

export interface PersistenceResult {
    outcome: PersistenceOutcome;
    /** Present for inserted/updated/already_present. */
    jobId?: string | number;
    /** Present for retryable/permanent. */
    reason?: string;
}

export function isSuccessOutcome(outcome: PersistenceOutcome): boolean {
    return outcome === 'inserted' || outcome === 'updated' || outcome === 'already_present';
}

export function isRetryable(outcome: PersistenceOutcome): boolean {
    return outcome === 'retryable';
}
