/**
 * W10 — declared single-writer guard.
 *
 * PostgreSQL advisory locks are session-scoped, so the guard works across
 * processes, not just within one. A second crawl process is refused before it
 * can read or write anything; the holder releases the lock on completion or
 * crash (the session ends, the lock disappears).
 */

import { createHash } from 'node:crypto';
import { pool } from './db.js';

export interface WriterLock {
    acquired: boolean;
    release(): Promise<void>;
}

/** Stable 32-bit signed key for an advisory lock namespace. */
export function advisoryKey(kind: string): number {
    const digest = createHash('sha256').update(`crawl-job:${kind}`).digest();
    return digest.readInt32BE(0);
}

export async function acquireSingleWriter(kind = 'crawl'): Promise<WriterLock> {
    const key = advisoryKey(kind);
    const client = await pool.connect();
    try {
        const result = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [key]);
        if (!result.rows[0]?.ok) {
            client.release();
            return { acquired: false, release: async () => {} };
        }
    } catch (err) {
        client.release();
        throw err;
    }

    let released = false;
    return {
        acquired: true,
        release: async () => {
            if (released) return;
            released = true;
            try {
                await client.query('SELECT pg_advisory_unlock($1)', [key]);
            } finally {
                client.release();
            }
        },
    };
}
