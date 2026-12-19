import '../config/env.js'; // validate configuration before any command logic
/**
 * src/db/migrate.ts
 *
 * Applies the versioned migrations in src/db/migrations.ts and records each
 * one in `schema_migrations`. Re-running is a no-op; `--check` reports pending
 * work without changing the schema or data (exit 3 = pending, exit 2 = drift).
 *
 * Run:  npm run db:migrate [-- --check]
 */

import type { PoolClient } from 'pg';
import { pool, closeDb, pingDb } from '../utils/db.js';
import { isDirectExecution } from '../utils/entrypoint.js';
import { MIGRATIONS, planMigrations, migrationChecksum } from './migrations.js';

const CREATE_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    id          TEXT PRIMARY KEY,
    checksum    TEXT NOT NULL,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

async function readApplied(db: Pick<PoolClient, 'query'>): Promise<Map<string, string>> {
    const result = await db.query<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations');
    return new Map(result.rows.map((row) => [row.id, row.checksum]));
}

async function inspectApplied(): Promise<Map<string, string>> {
    const client = await pool.connect();
    try {
        // Resolve and read the unqualified ledger on the same session/search_path.
        const { rows: [ledger] } = await client.query<{ present: boolean }>(
            "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
        );
        if (typeof ledger?.present !== 'boolean') throw new Error('Unexpected migration ledger probe result');
        if (!ledger.present) return new Map();
        return await readApplied(client);
    } finally {
        client.release();
    }
}

export async function migrate(checkOnly = false): Promise<number> {
    let applied: Map<string, string>;
    if (checkOnly) {
        try {
            applied = await inspectApplied();
        } catch (error) {
            const reason = error instanceof Error ? error.message : 'unknown database error';
            console.error('[migrate] Cannot inspect migration ledger: ' + reason);
            return 1;
        }
    } else {
        if (!(await pingDb())) {
            console.error('[migrate] Cannot reach PostgreSQL. Check PG* variables or DATABASE_URL.');
            return 1;
        }
        await pool.query(CREATE_MIGRATIONS_TABLE);
        applied = await readApplied(pool);
    }
    const plan = planMigrations(applied.keys());

    if (plan.unknown.length > 0) {
        console.error(`[migrate] Database has migrations this build does not know: ${plan.unknown.join(', ')}`);
        console.error('[migrate] Refusing to continue; deploy the matching build or restore a backup.');
        return 2;
    }

    for (const [id, checksum] of applied) {
        const migration = MIGRATIONS.find((m) => m.id === id);
        if (migration && migrationChecksum(migration.sql) !== checksum) {
            console.error(`[migrate] Migration ${id} changed after it was applied.`);
            console.error('[migrate] Add a new migration instead of editing a shipped one.');
            return 2;
        }
    }

    if (plan.upToDate) {
        console.log('[migrate] Schema is up to date.');
        return 0;
    }

    if (checkOnly) {
        console.log(`[migrate] ${plan.pending.length} migration(s) pending: ${plan.pending.map((m) => m.id).join(', ')}`);
        return 3;
    }

    for (const migration of plan.pending) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(migration.sql);
            await client.query(
                'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)',
                [migration.id, migrationChecksum(migration.sql)],
            );
            await client.query('COMMIT');
            console.log(`[migrate] applied ${migration.id} — ${migration.description}`);
        } catch (err) {
            await client.query('ROLLBACK');
            console.error(`[migrate] ${migration.id} failed: ${(err as Error).message}`);
            return 1;
        } finally {
            client.release();
        }
    }

    console.log('[migrate] Done.');
    return 0;
}

async function main(): Promise<void> {
    const code = await migrate(process.argv.includes('--check'));
    await closeDb();
    process.exitCode = code;
}

if (isDirectExecution(import.meta.url)) {
    main();
}
