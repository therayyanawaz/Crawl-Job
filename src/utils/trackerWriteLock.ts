import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, type BigIntStats } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';

export const TRACKER_LOCK_BASENAME = '.crawl-job-tracker.lock.sqlite';
const requireBuiltin = createRequire(import.meta.url);

export function trackerEntry(file: string): BigIntStats | undefined {
    try {
        return lstatSync(file, { bigint: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

export function assertTrackerFile(file: string): BigIntStats | undefined {
    const entry = trackerEntry(file);
    if (entry && (!entry.isFile() || entry.nlink !== 1n)) {
        throw new Error('Tracker writer refuses an aliased or non-regular file: ' + file);
    }
    return entry;
}

/**
 * Mutual exclusion for cooperating writers on a local filesystem. Use the
 * canonical parent so relative paths and directory aliases share a lock.
 * The empty SQLite file is never replaced, deleted, or used to store data.
 */
export function withTrackerWriteLock<T>(file: string, write: (canonicalFile: string) => T): T {
    const absolute = resolve(file);
    mkdirSync(dirname(absolute), { recursive: true });
    const parent = realpathSync.native(dirname(absolute));
    const canonical = join(parent, basename(absolute));
    if (basename(canonical).toLowerCase() === TRACKER_LOCK_BASENAME) {
        throw new Error('The tracker file must not be its writer lock.');
    }
    const path = join(parent, TRACKER_LOCK_BASENAME);
    try {
        closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (assertTrackerFile(path)?.size !== 0n) {
        throw new Error('Tracker writer lock must be an empty local file: ' + path);
    }

    // Existing leases are never opened/closed as a plain file descriptor.
    // SQLite supplies the process-scoped kernel lock; a hard kill releases it.
    const { DatabaseSync } = requireBuiltin('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path);
    try {
        try {
            db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
        } catch (error) {
            const code = (error as { errcode?: number }).errcode;
            if (code !== undefined && (code & 0xff) === 5) {
                throw new Error('Another tracker writer is active; retry after it finishes.', { cause: error });
            }
            throw error;
        }
        try {
            assertTrackerFile(canonical);
            return write(canonical);
        } finally {
            db.exec('ROLLBACK');
        }
    } finally {
        db.close();
    }
}
