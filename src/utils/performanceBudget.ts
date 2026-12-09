/**
 * W44 — budgets that come from measurements, and say so when there are none.
 *
 * The benchmark profiles are simulated: they replay canned counters. Treating
 * a simulated run as evidence of throughput is how a budget becomes decoration.
 * A budget here is only meaningful once real runs have been measured, so the
 * baseline records its provenance (what was measured, where, and when), the
 * thresholds are derived from those samples, and with no samples every check
 * answers 'unknown' instead of inventing a target.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { availableParallelism } from 'node:os';

export type BudgetStatus = 'ok' | 'warn' | 'breach' | 'unknown';
export type BudgetDirection = 'higher_is_better' | 'lower_is_better';

export interface KpiBudget {
    metric: string;
    direction: BudgetDirection;
    /** At or past this value the run is degraded but not failing. */
    warn: number | null;
    /** At or past this value the run breaks the budget. */
    breach: number | null;
    /** Where the numbers came from. Never empty: a budget without a basis is a guess. */
    basis: string;
    samples: number;
}

export interface PerformanceBaseline {
    version: 1;
    generatedAt: string;
    /** What produced the samples: 'measured' | 'synthetic' | 'manual'. */
    provenance: 'measured' | 'synthetic' | 'manual';
    environment: {
        platform: string;
        nodeVersion: string;
        cpus: number | null;
        note: string;
    };
    budgets: KpiBudget[];
    refresh: string;
}

export interface BudgetVerdict {
    metric: string;
    value: number | null;
    warn: number | null;
    breach: number | null;
    status: BudgetStatus;
    note: string;
}

const DEFAULT_HEADROOM_PCT = 25;
/** Smallest budget margin that still means something, in the metric's own units. */
const TIMING_FLOOR_MS = 0.05;
/** A budget must differ from the measured value by at least this much, in percent. */
const MIN_RELATIVE_MARGIN_PCT = 1;

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function worst(values: number[], direction: BudgetDirection): number {
    return direction === 'higher_is_better' ? Math.min(...values) : Math.max(...values);
}

/**
 * Derives thresholds from observed values: warn at the median, breach at the
 * worst sample minus a headroom margin. With no samples both are null and the
 * basis says why, so nothing downstream can mistake silence for a target.
 */
export function deriveBudgets(
    observations: Record<string, { values: number[]; direction: BudgetDirection; source: string }>,
    options: { headroomPct?: number } = {},
): KpiBudget[] {
    const headroom = (options.headroomPct ?? DEFAULT_HEADROOM_PCT) / 100;
    const budgets: KpiBudget[] = [];
    for (const [metric, { values, direction, source }] of Object.entries(observations)) {
        const clean = values.filter((v) => Number.isFinite(v));
        if (clean.length === 0) {
            budgets.push({
                metric, direction, warn: null, breach: null, samples: 0,
                basis: `no measurement yet (${source}); a budget needs evidence`,
            });
            continue;
        }
        // Timings are sub-millisecond, so a relative margin rounds to zero and a
        // budget of 0 would call every run a breach. Timings get an absolute floor;
        // percentages get a relative one (a 5% absolute margin on a 90% success
        // rate is not what "25% worse" means).
        const isTiming = /Ms$/.test(metric);
        const minMargin = isTiming ? TIMING_FLOOR_MS : MIN_RELATIVE_MARGIN_PCT;
        const withMargin = (value: number, apply: (v: number) => number) => isTiming
            ? Math.max(apply(value), value + minMargin)
            : apply(value);
        const warn = median(clean);
        const limit = worst(clean, direction);
        const breach = withMargin(limit, (v) => (direction === 'higher_is_better' ? v * (1 - headroom) : v * (1 + headroom)));
        budgets.push({
            metric,
            direction,
            // Three decimals: these are sub-millisecond timings and rounding to
            // 0.01 ms would make every measurement indistinguishable from the budget.
            warn: Math.round(warn * 1000) / 1000,
            breach: Math.round(breach * 1000) / 1000,
            samples: clean.length,
            basis: `${clean.length} ${source} sample(s); warn at the median, breach ${Math.round(headroom * 100)}% ${direction === 'higher_is_better' ? 'below' : 'above'} the worst run (minimum margin ${minMargin})`,
        });
    }
    return budgets;
}

/** Compares one observed KPI set against the budgets. Missing values are unknown. */
export function evaluateBudgets(
    kpi: Record<string, number | null | undefined>,
    budgets: readonly KpiBudget[],
): BudgetVerdict[] {
    return budgets.map((budget) => {
        const raw = kpi[budget.metric];
        const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
        if (value === null) {
            return { metric: budget.metric, value: null, warn: budget.warn, breach: budget.breach, status: 'unknown', note: 'the run did not report this metric' };
        }
        if (budget.warn === null || budget.breach === null) {
            return { metric: budget.metric, value, warn: null, breach: null, status: 'unknown', note: `no budget: ${budget.basis}` };
        }
        const worse = budget.direction === 'higher_is_better';
        const past = (threshold: number) => (worse ? value < threshold : value > threshold);
        if (past(budget.breach)) {
            return { metric: budget.metric, value, warn: budget.warn, breach: budget.breach, status: 'breach', note: `worse than the worst measured run with headroom (${budget.breach})` };
        }
        if (past(budget.warn)) {
            return { metric: budget.metric, value, warn: budget.warn, breach: budget.breach, status: 'warn', note: `below the typical measured run (${budget.warn})` };
        }
        return { metric: budget.metric, value, warn: budget.warn, breach: budget.breach, status: 'ok', note: 'within the measured range' };
    });
}

export function loadBaseline(filePath: string): PerformanceBaseline | null {
    if (!existsSync(filePath)) return null;
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as PerformanceBaseline;
        if (parsed?.version !== 1 || !Array.isArray(parsed.budgets)) return null;
        return parsed;
    } catch {
        return null;
    }
}

/** Writes the baseline atomically: a half-written budget file is worse than none. */
export function saveBaseline(filePath: string, baseline: PerformanceBaseline): void {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const temp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(baseline, null, 2) + '\n', 'utf-8');
    renameSync(temp, filePath);
}

export function environmentNote(): PerformanceBaseline['environment'] {
    const cpus = typeof availableParallelism === 'function' ? availableParallelism() : null;
    return {
        platform: `${process.platform}-${process.arch}`,
        nodeVersion: process.version,
        cpus,
        note: 'Wall-clock timings on this machine; absolute values do not transfer to other hardware.',
    };
}

export function summariseVerdicts(verdicts: readonly BudgetVerdict[]): {
    ok: number; warn: number; breach: number; unknown: number;
} {
    const counts = { ok: 0, warn: 0, breach: 0, unknown: 0 };
    for (const verdict of verdicts) counts[verdict.status] += 1;
    return counts;
}
