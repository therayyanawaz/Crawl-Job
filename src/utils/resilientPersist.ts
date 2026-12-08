/**
 * W11 — persistence recovery with a bounded budget.
 *
 * Only `retryable` outcomes are retried. A permanent refusal is returned
 * immediately, and every retry stops at the attempt ceiling or the run
 * deadline, so a database outage cannot stall the crawl indefinitely.
 */

import { log } from 'crawlee';
import { isRetryable, type PersistenceResult } from '../domain/outcomes.js';
import { persistJob } from './jobStore.js';
import { retryBounded } from './retry.js';
import type { StorableJob } from './jobStore.js';

export interface PersistRetryOptions {
    attempts?: number;
    baseDelayMs?: number;
    deadline?: number;
    sleep?: (ms: number) => Promise<void>;
}

function attemptsFromEnv(): number {
    const raw = Number(process.env.PERSIST_RETRY_ATTEMPTS ?? 3);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 3;
}

/**
 * Persists a job, retrying only recoverable failures.
 */
export async function persistWithRetry(
    job: StorableJob,
    options: PersistRetryOptions = {},
    persist: (job: StorableJob) => Promise<PersistenceResult> = persistJob
): Promise<{ result: PersistenceResult; attempts: number; exhausted: boolean }> {
    const { value, attempts, exhausted } = await retryBounded(() => persist(job), {
        attempts: options.attempts ?? attemptsFromEnv(),
        baseDelayMs: options.baseDelayMs ?? Number(process.env.PERSIST_RETRY_BASE_MS ?? 200),
        maxDelayMs: 2000,
        shouldRetry: (result) => isRetryable(result.outcome),
        deadline: options.deadline,
        sleep: options.sleep,
        onRetry: (attempt, result) => {
            log.warning(`[DB] retry ${attempt} for "${job.title}": ${result.reason ?? result.outcome}`);
        },
    });
    return { result: value, attempts, exhausted };
}
