/**
 * W11 — replay.
 *
 * A record that could not be stored durably is written to a dead-letter file
 * instead of being lost with the process. Replay re-attempts each entry with
 * the same bounded budget and keeps whatever still fails, so the file is a
 * work queue, not a log.
 */

import { deadLetterFile } from './statePaths.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { acquireReplayGuard, type ReplayGuard } from './runLock.js';
import { log } from 'crawlee';
import type { PersistenceResult } from '../domain/outcomes.js';
import { isDurableOutcome, type StorableJob } from './jobStore.js';
import { persistWithRetry, type PersistRetryOptions } from './resilientPersist.js';

export function deadLetterPath(): string {
    return deadLetterFile();
}

export interface DeadLetterEntry {
    recordedAt: string;
    runId: string;
    outcome: string;
    reason?: string;
    job: StorableJob;
}

export function recordFailure(job: StorableJob, result: PersistenceResult, runId: string): void {
    const entry: DeadLetterEntry = {
        recordedAt: new Date().toISOString(),
        runId,
        outcome: result.outcome,
        reason: result.reason,
        job,
    };
    const file = deadLetterPath();
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const fd = fs.openSync(file, 'a+', 0o600);
        try {
            const size = fs.fstatSync(fd).size;
            const last = Buffer.alloc(1);
            const separate = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
            fs.appendFileSync(fd, (separate ? '\n' : '') + JSON.stringify(entry) + '\n');
        } finally {
            fs.closeSync(fd);
        }
    } catch (err: any) {
        log.error(`[DeadLetter] could not record failure: ${err?.message ?? err}`);
    }
}

function snapshot(file: string) {
    let fd: number;
    try {
        fd = fs.openSync(file, 'r');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    try {
        return { stat: fs.fstatSync(fd), bytes: fs.readFileSync(fd) };
    } finally {
        fs.closeSync(fd);
    }
}

// Keep the original bytes, including whitespace, malformed UTF-8 and line endings.
function* lines(bytes: Buffer, warn = false) {
    let start = 0;
    for (let count = 1; start < bytes.length; count++) {
        const lf = bytes.indexOf(10, start);
        const end = lf < 0 ? bytes.length : lf + 1;
        const raw = bytes.subarray(start, end);
        start = end;
        const text = raw.toString('utf8');
        let entry: DeadLetterEntry | undefined;
        if (text.trim()) {
            try {
                const value = isUtf8(raw) && JSON.parse(text);
                if (typeof value?.job?.url === 'string' && typeof value.job.title === 'string') entry = value;
            } catch { /* Preserve invalid data for manual inspection. */ }
            if (!entry && warn) log.warning(`[DeadLetter] line ${count} is not a replayable record; left in place`);
        }
        yield { raw, entry };
    }
}

export function readFailures(): DeadLetterEntry[] {
    const current = snapshot(deadLetterPath());
    if (!current) return [];
    return [...lines(current.bytes, true)].flatMap(({entry}) => entry ? [entry] : []);
}

export interface ReplaySummary {
    attempted: number;
    recovered: number;
    remaining: number;
}

function replaceQueue(file: string, bytes: Buffer, mode: number) {
    if (bytes.length === 0) {
        fs.unlinkSync(file);
        return;
    }
    const tmp = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, bytes);
            fs.fchmodSync(fd, mode & 0o777);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, {force: true});
    }
}

/** Replays under the same DB writer lease as ingestion; delivery is at least once. */
export async function replayFailures(
    options: PersistRetryOptions = {},
    persist = (job: StorableJob, opts: PersistRetryOptions): Promise<PersistenceResult> =>
        persistWithRetry(job, opts).then(r => r.result),
    acquire: () => Promise<ReplayGuard> = acquireReplayGuard,
): Promise<ReplaySummary> {
    const file = deadLetterPath();
    const summary = { attempted: 0, recovered: 0, remaining: 0 };
    // An empty or malformed-only legacy queue has no DB work. Never mutate it here.
    if (readFailures().length === 0) return summary;
    const guard = await acquire();
    try {
        const original = snapshot(file);
        if (!original) return summary;
        const survivors: Buffer[] = [];
        for (const { raw, entry } of lines(original.bytes)) {
            if (entry) {
                summary.attempted++;
                if (isDurableOutcome(await persist(entry.job, options))) {
                    summary.recovered++;
                    continue;
                }
                summary.remaining++;
            }
            survivors.push(raw);
        }
        await guard.check();
        const latest = snapshot(file);
        if (!latest || latest.stat.dev !== original.stat.dev || latest.stat.ino !== original.stat.ino
            || latest.bytes.length < original.bytes.length
            || !latest.bytes.subarray(0, original.bytes.length).equals(original.bytes)) {
            throw new Error('Dead-letter queue was replaced or truncated during replay; refusing to rewrite it.');
        }
        const tail = latest.bytes.subarray(original.bytes.length);
        for (const {entry} of lines(tail)) if (entry) summary.remaining++;
        if (summary.recovered > 0) replaceQueue(file, Buffer.concat([...survivors, tail]), latest.stat.mode);
        return summary;
    } finally {
        await guard.release();
    }
}
