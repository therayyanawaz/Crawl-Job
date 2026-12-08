/**
 * W39 — one operation plan per maintenance command.
 *
 * Preview and execution are the same function with a different `mode`: the
 * candidate selection is computed once, hashed, and then either printed or
 * applied item by item. Nothing is re-selected at execution time, so a dry run
 * cannot disagree with the destructive run.
 */

import { createHash } from 'node:crypto';

export type PlanKind = 'archive' | 'upload' | 'cleanup' | 'reconcile';
export type PlanMode = 'preview' | 'apply';

export interface PlanItem {
    id: string;
    path?: string;
    sizeBytes?: number;
    hash?: string;
}

export interface OperationPlan {
    kind: PlanKind;
    mode: PlanMode;
    cutoffMs: number | null;
    items: PlanItem[];
    hash: string;
}

export type ItemStatus = 'applied' | 'skipped' | 'failed';

export interface ItemOutcome {
    id: string;
    status: ItemStatus;
    error?: string;
}

export interface ExecutionReport {
    kind: PlanKind;
    mode: PlanMode;
    planned: number;
    outcomes: ItemOutcome[];
    partial: boolean;
    exitCode: 0 | 1 | 2 | 3;
}

export class InvalidPlanError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidPlanError';
    }
}

/**
 * Build a deterministic plan. Duplicate ids and non-finite cutoffs are refused
 * rather than silently deduplicated: two items with one id means the caller's
 * selection is wrong.
 */
export function buildPlan(kind: PlanKind, mode: PlanMode, cutoffMs: number | null, items: PlanItem[]): OperationPlan {
    if (cutoffMs !== null && !Number.isFinite(cutoffMs)) {
        throw new InvalidPlanError(`cutoff must be a finite timestamp (received ${String(cutoffMs)})`);
    }
    const seen = new Set<string>();
    for (const item of items) {
        if (!item.id) throw new InvalidPlanError('every plan item needs an id');
        if (seen.has(item.id)) throw new InvalidPlanError(`duplicate plan item: ${item.id}`);
        seen.add(item.id);
    }
    const ordered = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const base = { kind, mode, cutoffMs, items: ordered };
    return { ...base, hash: hashPlan(base) };
}

function hashPlan(plan: Omit<OperationPlan, 'hash'>): string {
    const canonical = JSON.stringify({
        kind: plan.kind,
        mode: plan.mode,
        cutoffMs: plan.cutoffMs,
        items: plan.items.map((i) => [i.id, i.sizeBytes ?? null, i.hash ?? null]),
    });
    return createHash('sha256').update(canonical).digest('hex');
}

/** The single cutoff predicate; both preview and apply select through it. */
export function olderThan(modifiedAtMs: number, cutoffMs: number): boolean {
    if (!Number.isFinite(modifiedAtMs) || !Number.isFinite(cutoffMs)) return false;
    return modifiedAtMs < cutoffMs;
}

export async function executePlan(
    plan: OperationPlan,
    apply: (item: PlanItem) => Promise<void>,
    options: { stopOnError?: boolean } = {},
): Promise<ExecutionReport> {
    const stopOnError = options.stopOnError ?? true;
    const outcomes: ItemOutcome[] = [];
    let failed = false;

    for (const item of plan.items) {
        if (plan.mode === 'preview') {
            outcomes.push({ id: item.id, status: 'skipped' });
            continue;
        }
        if (failed && stopOnError) {
            outcomes.push({ id: item.id, status: 'skipped' });
            continue;
        }
        try {
            await apply(item);
            outcomes.push({ id: item.id, status: 'applied' });
        } catch (err) {
            failed = true;
            outcomes.push({ id: item.id, status: 'failed', error: (err as Error).message });
        }
    }

    const failures = outcomes.filter((o) => o.status === 'failed').length;
    return {
        kind: plan.kind,
        mode: plan.mode,
        planned: plan.items.length,
        outcomes,
        partial: failures > 0,
        exitCode: failures === 0 ? 0 : 1,
    };
}

/**
 * A destructive successor may only run when its prerequisite actually applied.
 * Preview never satisfies a prerequisite.
 */
export function prerequisiteSatisfied(report: ExecutionReport): boolean {
    if (report.mode !== 'apply') return false;
    return report.exitCode === 0 && report.outcomes.every((o) => o.status === 'applied');
}

export interface CrossStoreMismatch {
    id: string;
    reason: 'missing_remote' | 'missing_local' | 'size_mismatch' | 'hash_mismatch';
}

/** Count + per-item hash/size comparison used by reconcile. */
export function crossStoreCheck(
    local: PlanItem[],
    remote: PlanItem[],
): { localCount: number; remoteCount: number; mismatches: CrossStoreMismatch[] } {
    const localById = new Map(local.map((i) => [i.id, i]));
    const remoteById = new Map(remote.map((i) => [i.id, i]));
    const mismatches: CrossStoreMismatch[] = [];

    for (const [id, item] of localById) {
        const other = remoteById.get(id);
        if (!other) {
            mismatches.push({ id, reason: 'missing_remote' });
            continue;
        }
        if (item.sizeBytes !== undefined && other.sizeBytes !== undefined && item.sizeBytes !== other.sizeBytes) {
            mismatches.push({ id, reason: 'size_mismatch' });
        } else if (item.hash && other.hash && item.hash !== other.hash) {
            mismatches.push({ id, reason: 'hash_mismatch' });
        }
    }
    for (const id of remoteById.keys()) {
        if (!localById.has(id)) mismatches.push({ id, reason: 'missing_local' });
    }

    return { localCount: local.length, remoteCount: remote.length, mismatches };
}
