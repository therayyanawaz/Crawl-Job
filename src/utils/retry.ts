/**
 * W11 — bounded recovery.
 *
 * Every retry here has a hard attempt ceiling and a deadline. Nothing backs
 * off forever, and a permanent failure is never retried.
 */

export interface RetryOptions<T> {
    /** Total attempts including the first. Must be >= 1. */
    attempts: number;
    /** First delay; doubled per attempt. */
    baseDelayMs?: number;
    /** Delay ceiling. */
    maxDelayMs?: number;
    /** Return true to retry the result. */
    shouldRetry: (value: T) => boolean;
    /** Absolute time after which no further attempt is started. */
    deadline?: number;
    /** Called before each retry, for logging. */
    onRetry?: (attempt: number, value: T) => void;
    /** Injectable sleep so tests do not wait. */
    sleep?: (ms: number) => Promise<void>;
}

export interface RetryResult<T> {
    value: T;
    attempts: number;
    /** True when the loop stopped because the deadline passed or attempts ran out. */
    exhausted: boolean;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `operation` until it returns a value that should not be retried, the
 * attempt budget is spent, or the deadline passes.
 */
export async function retryBounded<T>(
    operation: (attempt: number) => Promise<T>,
    options: RetryOptions<T>
): Promise<RetryResult<T>> {
    const attempts = Math.max(1, Math.floor(options.attempts));
    const base = Math.max(0, options.baseDelayMs ?? 250);
    const cap = Math.max(base, options.maxDelayMs ?? 5000);
    const sleep = options.sleep ?? realSleep;

    let value = await operation(1);
    let used = 1;

    while (options.shouldRetry(value) && used < attempts) {
        if (options.deadline !== undefined && Date.now() >= options.deadline) {
            return { value, attempts: used, exhausted: true };
        }
        options.onRetry?.(used + 1, value);
        const delay = Math.min(cap, base * 2 ** (used - 1));
        await sleep(delay);
        if (options.deadline !== undefined && Date.now() >= options.deadline) {
            return { value, attempts: used, exhausted: true };
        }
        value = await operation(used + 1);
        used++;
    }

    return { value, attempts: used, exhausted: options.shouldRetry(value) };
}

export class DeadlineExceeded extends Error {
    constructor(label: string) {
        super(`${label} exceeded its deadline`);
        this.name = 'DeadlineExceeded';
    }
}

/**
 * Rejects when `work` has not settled within `ms`. The underlying work is not
 * cancelled: it may still finish, so callers must treat this as a hand-off,
 * not a guarantee that nothing was written.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, label = 'operation'): Promise<T> {
    if (!Number.isFinite(ms) || ms <= 0) return work;
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new DeadlineExceeded(label)), ms);
        work.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (err) => { clearTimeout(timer); reject(err); }
        );
    });
}
