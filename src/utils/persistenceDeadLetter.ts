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
import { log } from 'crawlee';
import type { PersistenceResult } from '../domain/outcomes.js';
import type { StorableJob } from './jobStore.js';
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
    try {
        fs.mkdirSync(path.dirname(deadLetterPath()), { recursive: true });
        fs.appendFileSync(deadLetterPath(), JSON.stringify(entry) + '\n', 'utf8');
    } catch (err: any) {
        log.error(`[DeadLetter] could not record failure: ${err?.message ?? err}`);
    }
}

/** Reads every recorded failure; a malformed line is reported, not skipped silently. */
export function readFailures(): DeadLetterEntry[] {
    const file = deadLetterPath();
    if (!fs.existsSync(file)) return [];
    const entries: DeadLetterEntry[] = [];
    for (const [index, line] of fs.readFileSync(file, 'utf8').split('\n').entries()) {
        if (!line.trim()) continue;
        try {
            entries.push(JSON.parse(line) as DeadLetterEntry);
        } catch {
            log.warning(`[DeadLetter] line ${index + 1} is not valid JSON; left in place`);
        }
    }
    return entries;
}

export interface ReplaySummary {
    attempted: number;
    recovered: number;
    remaining: number;
}

/**
 * Re-attempts each recorded failure once through the bounded retry budget.
 * Recovered entries are dropped; the rest are rewritten atomically. A line that
 * cannot be parsed is kept verbatim: corrupt state is reported, never deleted.
 */
export async function replayFailures(
    options: PersistRetryOptions = {},
    persist?: (job: StorableJob, options: PersistRetryOptions) => Promise<PersistenceResult>
): Promise<ReplaySummary> {
    const run = persist ?? ((job: StorableJob, opts: PersistRetryOptions) =>
        persistWithRetry(job, opts).then((r) => r.result));
    const file = deadLetterPath();
    const entries = readFailures();
    const unparsable: string[] = [];
    if (fs.existsSync(file)) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
                JSON.parse(line);
            } catch {
                unparsable.push(line);
            }
        }
    }
    const failing: DeadLetterEntry[] = [];
    let recovered = 0;

    for (const entry of entries) {
        const result = await run(entry.job, options);
        if (result.outcome === 'inserted' || result.outcome === 'already_present') recovered++;
        else failing.push(entry);
    }

    const lines = [...failing.map((e) => JSON.stringify(e)), ...unparsable];
    if (lines.length === 0) {
        fs.rmSync(file, { force: true });
    } else {
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
        fs.renameSync(tmp, file);
    }

    return { attempted: entries.length, recovered, remaining: failing.length };
}
