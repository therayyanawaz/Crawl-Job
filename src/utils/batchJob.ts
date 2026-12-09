/**
 * W32 — the resumable batch workflow.
 *
 * A batch is a list of job URLs. Each entry moves through a real stage
 * pipeline (fetch → evaluate → record) and the outcome is written back to a
 * durable state file after *every* entry, so an interrupted batch resumes
 * where it stopped instead of starting over or pretending to be complete.
 *
 * Nothing here reports success it did not observe: an entry becomes
 * `completed` only when the evaluator returned a report, and `failed` carries
 * the reason. A missing API key or a refused budget stops the batch with the
 * remaining entries intact as `pending`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type BatchEntryStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';

export interface BatchEntry {
    id: string;
    url: string;
    title: string;
    company: string;
    status: BatchEntryStatus;
    attempts: number;
    lastError?: string;
    reportFile?: string;
    score?: number;
    updatedAt?: string;
}

export interface BatchState {
    version: 1;
    createdAt: string;
    updatedAt: string;
    entries: BatchEntry[];
}

export const BATCH_STATE_VERSION = 1;

export function entryId(url: string): string {
    return String(url).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 64);
}

/** Parses the batch TSV (`url<TAB>title<TAB>company`), tolerating a header row. */
export function parseBatchInput(content: string): BatchEntry[] {
    const entries: BatchEntry[] = [];
    const seen = new Set<string>();
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const [url, title, company] = line.split('\t');
        if (!/^https?:\/\//i.test(url ?? '') || /^url$/i.test(url.trim())) continue;
        const id = entryId(url.trim());
        if (seen.has(id)) continue;
        seen.add(id);
        entries.push({
            id,
            url: url.trim(),
            title: (title ?? '').trim(),
            company: (company ?? '').trim(),
            status: 'pending',
            attempts: 0,
        });
    }
    return entries;
}

/**
 * Merges an input list into an existing state. Already-known URLs keep their
 * status; `processing` entries from a previous interrupted run are returned to
 * `pending` so they are retried rather than stranded forever.
 */
export function mergeIntoState(state: BatchState, incoming: BatchEntry[], now = new Date()): BatchState {
    const stamp = now.toISOString();
    const byId = new Map(state.entries.map((e) => [e.id, { ...e }]));
    for (const entry of incoming) {
        const existing = byId.get(entry.id);
        if (existing) {
            existing.title = existing.title || entry.title;
            existing.company = existing.company || entry.company;
            if (existing.status === 'processing') {
                existing.status = 'pending';
                existing.lastError = 'interrupted while processing; retried';
                existing.updatedAt = stamp;
            }
            continue;
        }
        byId.set(entry.id, { ...entry, updatedAt: stamp });
    }
    return { ...state, updatedAt: stamp, entries: [...byId.values()] };
}

export function newState(entries: BatchEntry[], now = new Date()): BatchState {
    const stamp = now.toISOString();
    return { version: BATCH_STATE_VERSION, createdAt: stamp, updatedAt: stamp, entries };
}

export function serializeState(state: BatchState): string {
    const lines = state.entries.map((e) =>
        [
            e.id, e.url, e.title, e.company, e.status, String(e.attempts),
            (e.lastError ?? '').replace(/[\t\r\n]+/g, ' '), e.reportFile ?? '', e.score ?? '', e.updatedAt ?? '',
        ].join('\t'),
    );
    return [`# crawljob-batch-state v${state.version}`, ...lines].join('\n') + '\n';
}

const STATUSES = new Set<BatchEntryStatus>(['pending', 'processing', 'completed', 'failed', 'skipped']);

export function parseState(content: string): BatchState {
    const entries: BatchEntry[] = [];
    let created = new Date(0).toISOString();
    let updated = created;
    for (const rawLine of content.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        if (rawLine.startsWith('#')) continue;
        const [id, url, title, company, status, attempts, lastError, reportFile, score, updatedAt] = rawLine.split('\t');
        if (!id || !url) continue;
        const parsedStatus = STATUSES.has(status as BatchEntryStatus) ? (status as BatchEntryStatus) : 'pending';
        const entry: BatchEntry = {
            id,
            url,
            title: title ?? '',
            company: company ?? '',
            status: parsedStatus === 'processing' ? 'pending' : parsedStatus,
            attempts: Number.parseInt(attempts ?? '0', 10) || 0,
        };
        if (lastError) entry.lastError = lastError;
        if (reportFile) entry.reportFile = reportFile;
        const scoreValue = Number.parseFloat(score ?? '');
        if (Number.isFinite(scoreValue)) entry.score = scoreValue;
        if (updatedAt) {
            entry.updatedAt = updatedAt;
            if (updatedAt > updated) updated = updatedAt;
            if (updatedAt < created) created = updatedAt;
        }
        entries.push(entry);
    }
    return { version: BATCH_STATE_VERSION, createdAt: created, updatedAt: updated, entries };
}

/** Atomic read/write so an interrupted save never leaves a half-written state. */
export function loadState(path: string): BatchState | null {
    if (!existsSync(path)) return null;
    return parseState(readFileSync(path, 'utf8'));
}

export function saveState(path: string, state: BatchState): void {
    mkdirSync(dirname(path) || '.', { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, serializeState(state));
    renameSync(tmp, path);
}

export interface BatchPlan {
    todo: BatchEntry[];
    skipped: BatchEntry[];
    blocked: Array<{ entry: BatchEntry; reason: string }>;
}

/**
 * Decides what a (resumed) run should do. Entries commute between states:
 * `completed`/`skipped` never run again, `failed` runs only while it has
 * attempts left, and a refusal (missing key, spent budget, offline) blocks the
 * whole plan instead of marking entries failed.
 */
export function planBatch(
    state: BatchState,
    opts: { minScore?: number; maxRetries?: number; retryFailed?: boolean; onlyPending?: boolean } = {},
): BatchPlan {
    const maxRetries = opts.maxRetries ?? 3;
    const todo: BatchEntry[] = [];
    const skipped: BatchEntry[] = [];
    for (const entry of state.entries) {
        if (entry.status === 'completed' || entry.status === 'skipped') {
            skipped.push(entry);
            continue;
        }
        if (entry.status === 'failed') {
            if (!opts.retryFailed) {
                skipped.push(entry);
                continue;
            }
            if (entry.attempts >= maxRetries) {
                skipped.push(entry);
                continue;
            }
        }
        if (entry.score !== undefined && opts.minScore !== undefined && entry.score < opts.minScore) {
            skipped.push(entry);
            continue;
        }
        todo.push(entry);
    }
    return { todo, skipped, blocked: [] };
}

export interface StageHooks {
    /** Fetches the job page and returns the description text. */
    fetchDescription(entry: BatchEntry): Promise<string>;
    /** Runs the evaluator; throws when it refuses or fails. */
    evaluate(entry: BatchEntry, description: string): Promise<{ score: number; reportFile: string | null }>;
    /** Awaited after every state transition so a crash loses at most one entry. */
    persist(state: BatchState): void | Promise<void>;
    onEvent?: (message: string) => void;
    concurrency?: number;
}

export interface BatchRunResult {
    completed: number;
    failed: number;
    skipped: number;
    remaining: number;
    stoppedEarly: string | null;
}

/**
 * Runs the plan. Persistence happens *before* each stage transition and after
 * each outcome, so `processing` in the state file always means "interrupted".
 */
export async function runBatchPlan(state: BatchState, plan: BatchPlan, hooks: StageHooks): Promise<BatchRunResult> {
    const say = hooks.onEvent ?? (() => {});
    const concurrency = Math.max(1, Math.min(32, Math.floor(hooks.concurrency ?? 1)));
    const queue = [...plan.todo];
    const stamp = () => new Date().toISOString();
    let completed = 0;
    let failed = 0;
    let stoppedEarly: string | null = null;

    const worker = async (): Promise<void> => {
        while (queue.length > 0) {
            if (stoppedEarly) return;
            const entry = queue.shift();
            if (!entry) return;
            entry.status = 'processing';
            entry.attempts += 1;
            entry.updatedAt = stamp();
            await hooks.persist(state);
            try {
                const description = await hooks.fetchDescription(entry);
                if (!description || description.trim().length < 40) {
                    throw new Error('no job description could be fetched from the page');
                }
                const outcome = await hooks.evaluate(entry, description);
                entry.status = 'completed';
                entry.score = outcome.score;
                entry.reportFile = outcome.reportFile ?? undefined;
                delete entry.lastError;
                completed++;
                say(`completed ${entry.title || entry.url} (${outcome.score}/5)`);
            } catch (err) {
                const message = (err as Error).message || String(err);
                entry.status = 'failed';
                entry.lastError = message;
                entry.updatedAt = stamp();
                if (isRefusal(message)) {
                    entry.status = 'pending';
                    entry.attempts -= 1;
                    stoppedEarly = message;
                    say(`stopped: ${message}`);
                    await hooks.persist(state);
                    return;
                }
                failed++;
                say(`failed ${entry.title || entry.url}: ${message}`);
            }
            entry.updatedAt = stamp();
            await hooks.persist(state);
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const remaining = state.entries.filter((e) => e.status === 'pending' || e.status === 'processing').length;
    return { completed, failed, skipped: plan.skipped.length, remaining, stoppedEarly };
}

/**
 * A refusal is an environment problem, not an entry problem: spending no budget
 * and having no credentials must not burn an entry's retries.
 */
export function isRefusal(message: string): boolean {
    return /api[_ ]?key|not configured|budget|no provider|quota exhausted|offline/i.test(message);
}

/** Resolves the state file next to an output directory. */
export function statePathFor(outputDir: string): string {
    return resolve(outputDir, 'state.tsv');
}
