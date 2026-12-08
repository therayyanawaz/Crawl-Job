/**
 * W12 — deterministic shutdown.
 *
 * Shutdown is triggered from several places (SIGINT, SIGTERM, the q key, the
 * run deadline, a fatal error). Each used to race the others: the guard flag
 * stopped a second cleanup from starting but not from calling process.exit
 * while the first was still draining.
 *
 * This controller makes one shutdown promise authoritative. Steps run in
 * order, a failing step does not skip the rest, and the whole sequence is
 * bounded by a hard timeout so a stuck pool cannot prevent the exit.
 */

export type ShutdownReason = 'SIGINT' | 'SIGTERM' | 'deadline' | 'manual' | 'fatal' | 'completed';

/** Conventional exit codes; 0 means the run finished on its own. */
export const EXIT_CODES: Record<ShutdownReason, number> = {
    completed: 0,
    manual: 0,
    fatal: 1,
    SIGINT: 130,
    SIGTERM: 143,
    deadline: 4,
};

export interface ShutdownStep {
    name: string;
    run: () => Promise<void> | void;
    /** Milliseconds this step may take before it is abandoned. */
    timeoutMs?: number;
}

export interface ShutdownReport {
    reason: ShutdownReason;
    exitCode: number;
    /** Steps that completed, in order. */
    completed: string[];
    failed: Array<{ step: string; error: string }>;
    timedOut: string[];
    /** True when the hard deadline forced the exit. */
    forced: boolean;
}

export interface LifecycleOptions {
    steps: ShutdownStep[];
    /** Total budget for all steps. */
    timeoutMs?: number;
    /** Injected for tests; defaults to process.exit. */
    exit?: (code: number) => void;
    onStepStart?: (name: string) => void;
}

const DEFAULT_TOTAL_MS = 15_000;

type StepOutcome = { status: 'done' } | { status: 'timeout' } | { status: 'error'; error: unknown };

function withTimeout(work: Promise<void> | void, ms: number): Promise<StepOutcome> {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) { settled = true; resolve({ status: 'timeout' }); }
        }, ms);
        Promise.resolve(work).then(
            () => { if (!settled) { settled = true; clearTimeout(timer); resolve({ status: 'done' }); } },
            (error) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ status: 'error', error }); } }
        );
    });
}

export function createLifecycle(options: LifecycleOptions) {
    const exit = options.exit ?? ((code: number) => process.exit(code));
    const totalMs = options.timeoutMs ?? DEFAULT_TOTAL_MS;
    let active: Promise<ShutdownReport> | null = null;

    async function execute(reason: ShutdownReason, exitCode: number): Promise<ShutdownReport> {
        const report: ShutdownReport = {
            reason,
            exitCode,
            completed: [],
            failed: [],
            timedOut: [],
            forced: false,
        };
        const deadline = Date.now() + totalMs;

        for (const step of options.steps) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                report.timedOut.push(step.name);
                report.forced = true;
                break;
            }
            options.onStepStart?.(step.name);
            const budget = Math.min(step.timeoutMs ?? remaining, remaining);
            const outcome = await withTimeout(Promise.resolve().then(step.run), budget);
            if (outcome.status === 'timeout') {
                report.timedOut.push(step.name);
                report.forced = true;
            } else if (outcome.status === 'error') {
                const err = outcome.error as any;
                report.failed.push({ step: step.name, error: err?.message ?? String(err) });
            } else {
                report.completed.push(step.name);
            }
        }

        return report;
    }

    /**
     * Starts (or joins) the shutdown. Later calls never re-run the steps and
     * never exit early; they receive the same report.
     */
    function shutdown(reason: ShutdownReason, exitCode = EXIT_CODES[reason] ?? 1): Promise<ShutdownReport> {
        if (active) return active;
        active = execute(reason, exitCode).then((report) => {
            exit(report.exitCode);
            return report;
        });
        return active;
    }

    /** True once shutdown has started; signal handlers use this to escalate. */
    function isShuttingDown(): boolean {
        return active !== null;
    }

    return { shutdown, isShuttingDown };
}
