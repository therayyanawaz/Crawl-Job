/**
 * src/utils/reportNumReserver.ts
 *
 * Atomically reserve the next report number — prevents the race condition
 * described in career-ops #749: when two processes (or parallel workers)
 * independently compute max(existing)+1 and collide on the same slot.
 *
 * HOW IT WORKS
 * ─────────────
 * Uses fs.writeFileSync(path, data, { flag: 'wx' }) — which maps to
 * open(O_CREAT|O_EXCL) on POSIX and CreateFile(CREATE_NEW) on Windows —
 * to create a sentinel file atomically. If two processes try to claim the
 * same number simultaneously only one succeeds; the loser increments and
 * retries. No external lock daemon or advisory file is needed.
 *
 * The sentinel is a zero-byte marker named NNN-RESERVED.md inside reports/.
 * The caller must:
 *   1. Run reserveReportNum() to get a number.
 *   2. Write the real report file NNN-{slug}-{date}.md.
 *   3. Delete the sentinel (or let gcStaleSentinels() clean it up).
 *
 * Commands:
 *   tracker reserve-num              # Reserve the next slot (stdout: 035)
 *   tracker reserve-num --release N  # Release (delete) sentinel for N
 *   tracker reserve-num --gc         # Remove stale sentinels > 4h old
 *
 * Ported from career-ops/reserve-report-num.mjs.
 */

import {
    existsSync, mkdirSync, readdirSync, writeFileSync, unlinkSync, statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

// ─── Constants ───────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const REPORTS_DIR = resolve(PROJECT_ROOT, 'reports');

// Sentinels older than this are considered stale and may be GC'd.
// 4 hours covers any reasonable interactive or batch session.
const MAX_SENTINEL_AGE_MS = 4 * 60 * 60 * 1000;

// Maximum retries before giving up (guards against pathological contention —
// in practice 2-3 parallel windows resolve in < 5 tries).
const MAX_RETRIES = 50;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function pad(n: number): string {
    return String(n).padStart(3, '0');
}

/** Return the highest numeric slot currently taken in reports/ (files + sentinels). */
export function maxSlot(): number {
    if (!existsSync(REPORTS_DIR)) return 0;
    const entries = readdirSync(REPORTS_DIR);
    let max = 0;
    for (const name of entries) {
        const m = name.match(/^(\d{3})-/);
        if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    return max;
}

/** Attempt to atomically claim slot n. Returns true on success. */
export function claimSlot(n: number): boolean {
    // Check if any file (real report or sentinel) already occupies this slot
    if (existsSync(REPORTS_DIR)) {
        const prefix = `${pad(n)}-`;
        const alreadyExists = readdirSync(REPORTS_DIR).some(name => name.startsWith(prefix));
        if (alreadyExists) return false;
    }

    const sentinel = join(REPORTS_DIR, `${pad(n)}-RESERVED.md`);
    try {
        // 'wx' = O_CREAT | O_EXCL — fails if file already exists
        writeFileSync(sentinel, '', { flag: 'wx' });
        return true;
    } catch (err: any) {
        if (err.code === 'EEXIST') return false; // another process beat us
        throw err; // unexpected FS error
    }
}

/** Release (delete) the sentinel for slot n. */
export function releaseSlot(n: number): void {
    const sentinel = join(REPORTS_DIR, `${pad(n)}-RESERVED.md`);
    if (existsSync(sentinel)) unlinkSync(sentinel);
}

/**
 * Atomically reserve the next available report number.
 * Returns a zero-padded 3-digit string (e.g. "035").
 * Throws if unable to claim a slot after MAX_RETRIES attempts.
 */
export function reserveReportNum(): string {
    mkdirSync(REPORTS_DIR, { recursive: true });

    let candidate = maxSlot() + 1;
    let tries = 0;

    while (tries < MAX_RETRIES) {
        if (claimSlot(candidate)) {
            return pad(candidate);
        }
        // Slot already taken (sentinel or real file appeared) — try next
        candidate++;
        tries++;
    }

    throw new Error(`Cannot claim a report slot after ${MAX_RETRIES} retries`);
}

/** GC stale sentinels (no real report was written within MAX_SENTINEL_AGE_MS). */
export function gcStaleSentinels(): number {
    if (!existsSync(REPORTS_DIR)) return 0;
    const now = Date.now();
    let removed = 0;
    for (const name of readdirSync(REPORTS_DIR)) {
        if (!name.endsWith('-RESERVED.md')) continue;
        const full = join(REPORTS_DIR, name);
        try {
            const { mtimeMs } = statSync(full);
            if (now - mtimeMs > MAX_SENTINEL_AGE_MS) {
                unlinkSync(full);
                removed++;
                console.error(`reserve-report-num: GC stale sentinel ${name}`);
            }
        } catch {
            // Already gone — fine
        }
    }
    if (removed > 0) {
        console.error(`reserve-report-num: removed ${removed} stale sentinel(s)`);
    }
    return removed;
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

export async function reserveNumCli(args: string[] = []): Promise<void> {
    if (args.includes('--help') || args.includes('-h')) {
        console.log(`\n╔══════════════════════════════════════════════════════════╗
║      Crawl-Job — Report Number Reserver               ║
╚══════════════════════════════════════════════════════════╝

  Atomically reserve the next report number using O_CREAT|O_EXCL
  sentinel files. Prevents race conditions when multiple processes
  try to claim the same slot.

  USAGE
    tracker reserve-num              Reserve the next slot (stdout: 035)
    tracker reserve-num --release N  Release (delete) sentinel for N
    tracker reserve-num --gc         Remove stale sentinels > 4h old

  EXAMPLES
    tsx src/utils/pipeline.ts tracker reserve-num
    tsx src/utils/pipeline.ts tracker reserve-num --release 035
    tsx src/utils/pipeline.ts tracker reserve-num --gc
`);
        return;
    }

    const releaseIdx = args.indexOf('--release');
    if (releaseIdx !== -1) {
        const n = parseInt(args[releaseIdx + 1] || '', 10);
        if (isNaN(n) || n < 1 || n > 999) {
            console.error('Usage: tracker reserve-num --release <NNN> (3-digit number)');
            process.exit(1);
        }
        releaseSlot(n);
        console.error(`Released slot ${pad(n)}`);
        return;
    }

    if (args.includes('--gc')) {
        const removed = gcStaleSentinels();
        console.error(`GC complete: ${removed} stale sentinel(s) removed`);
        return;
    }

    try {
        const num = reserveReportNum();
        process.stdout.write(num + '\n');
    } catch (err: any) {
        console.error(err.message);
        process.exit(1);
    }
}
