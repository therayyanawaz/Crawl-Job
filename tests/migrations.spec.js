import { MIGRATIONS, planMigrations, migrationChecksum } from '../dist/db/migrations.js';

const tests = [];

tests.push({
    name: 'migration ids are unique, ordered and immutable-looking',
    run: async () => {
        const ids = MIGRATIONS.map((m) => m.id);
        if (new Set(ids).size !== ids.length) throw new Error('duplicate migration id');
        for (const id of ids) {
            if (!/^\d{4}_[a-z0-9_]+$/.test(id)) throw new Error(`bad id: ${id}`);
        }
        const sorted = [...ids].sort();
        if (sorted.join() !== ids.join()) throw new Error('migrations are not in order');
    },
});

tests.push({
    name: 'every migration is re-runnable',
    run: async () => {
        for (const m of MIGRATIONS) {
            const statements = m.sql.split(';').map((s) => s.trim()).filter(Boolean);
            for (const stmt of statements) {
                if (/^CREATE (TABLE|INDEX)/i.test(stmt) && !/IF NOT EXISTS/i.test(stmt)) {
                    throw new Error(`${m.id} has a non-idempotent statement: ${stmt.slice(0, 60)}`);
                }
                if (/^ALTER TABLE/i.test(stmt) && !/IF NOT EXISTS/i.test(stmt)) {
                    throw new Error(`${m.id} alters without IF NOT EXISTS`);
                }
            }
        }
    },
});

tests.push({
    name: 'the plan applies only unapplied migrations',
    run: async () => {
        const fresh = planMigrations([]);
        if (fresh.pending.length !== MIGRATIONS.length) throw new Error('fresh database must apply all');
        if (fresh.upToDate) throw new Error('fresh database is not up to date');

        const partial = planMigrations([MIGRATIONS[0].id]);
        if (partial.pending.length !== MIGRATIONS.length - 1) throw new Error('applied migration was scheduled again');

        const complete = planMigrations(MIGRATIONS.map((m) => m.id));
        if (!complete.upToDate || complete.pending.length !== 0) throw new Error('complete plan is not a no-op');
    },
});

tests.push({
    name: 'unknown applied migrations are reported as drift',
    run: async () => {
        const plan = planMigrations(['9999_from_the_future']);
        if (plan.unknown.length !== 1) throw new Error('drift not detected');
        if (plan.upToDate) throw new Error('drift must not look up to date');
    },
});

tests.push({
    name: 'checksums are stable and change with the SQL',
    run: async () => {
        const a = migrationChecksum(MIGRATIONS[0].sql);
        if (a !== migrationChecksum(MIGRATIONS[0].sql)) throw new Error('checksum is not stable');
        if (a === migrationChecksum(MIGRATIONS[0].sql + ' -- changed')) throw new Error('checksum ignores changes');
        if (!/^[a-f0-9]{64}$/.test(a)) throw new Error('checksum is not sha256 hex');
    },
});

export default tests;
