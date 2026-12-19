import assert from 'node:assert/strict';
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


const PROBE = "SELECT to_regclass('schema_migrations') IS NOT NULL AS present";
const READ = 'SELECT id, checksum FROM schema_migrations';
const currentRows = MIGRATIONS.map(({ id, sql }) => ({ id, checksum: migrationChecksum(sql) }));
const failure = (code) => Object.assign(new Error('Synthetic database error ' + code), { code });
const normalize = (sql) => sql.trim().replace(/\s+/g, ' ');

async function withRecordingDb(options, run) {
    const [{ pool }, { migrate }] = await Promise.all([
        import('../dist/utils/db.js'),
        import('../dist/db/migrate.js'),
    ]);
    const originalQuery = pool.query;
    const originalConnect = pool.connect;
    const calls = [];
    const errors = [];
    const originalError = console.error;
    const actualRows = options.rows ?? [];
    const handle = (scope, sql, values) => {
        const text = normalize(sql);
        calls.push([scope, text, values]);
        if (scope === 'pool' && text === 'SELECT 1') return { rows: [{}] };
        if (scope === 'pool' && /^CREATE TABLE IF NOT EXISTS schema_migrations/.test(text)) {
            if (!options.apply) throw new Error('check unexpectedly tried DDL: ' + text);
            return { rows: [] };
        }
        if (scope === 'client' && text === PROBE) {
            if (options.probeError) throw options.probeError;
            return { rows: options.probeRows ?? [{ present: options.present ?? true }] };
        }
        if (text === READ && (scope === 'client' || options.apply)) {
            if (options.readError) throw options.readError;
            return { rows: actualRows };
        }
        if (options.apply && scope === 'client') {
            if (options.applyError && text === normalize(options.sql)) throw options.applyError;
            return { rows: [] };
        }
        throw new Error('Unexpected or mutating SQL for ' + scope + ': ' + text);
    };
    pool.query = async (sql, values) => handle('pool', sql, values);
    pool.connect = async () => {
        calls.push(['connect']);
        if (options.connectError) throw options.connectError;
        return { query: async (sql, values) => handle('client', sql, values), release: () => calls.push(['release']) };
    };
    console.error = (...args) => errors.push(args.join(' '));
    try {
        const result = await migrate(!options.apply);
        await run({ result, calls, errors });
    } finally {
        console.error = originalError;
        pool.query = originalQuery;
        pool.connect = originalConnect;
    }
}

for (const [description, response, code, readLedger] of [
    ['reports an absent ledger as pending without creating it', { present: false }, 3, false],
    ['reports an existing empty ledger as pending', { rows: [] }, 3, true],
    ['reports a partial ledger as pending', { rows: currentRows.slice(0, 1) }, 3, true],
    ['reports a matching ledger as current', { rows: currentRows }, 0, true],
    ['reports an unknown migration as drift', { rows: [{ id: '9999_unknown', checksum: 'unused' }] }, 2, true],
    ['reports a changed checksum as drift', { rows: [{ ...currentRows[0], checksum: 'wrong' }] }, 2, true],
]) {
    tests.push({
        name: "migrate --check " + description,
        run: () => withRecordingDb(response, ({ result, calls }) => {
            assert.equal(result, code);
            assert.deepEqual(calls, [
                ['connect'],
                ['client', PROBE, undefined],
                ...(readLedger ? [['client', READ, undefined]] : []),
                ['release'],
            ], 'check used only SELECT statements on one client session');
        }),
    });
}

for (const [stage, errorCode, expectedCalls] of [
    ['connectError', '08006', [['connect']]],
    ['probeError', '42501', [['connect'], ['client', PROBE, undefined], ['release']]],
    ['readError', '42501', [['connect'], ['client', PROBE, undefined], ['client', READ, undefined], ['release']]],
    ['readError', '42P01', [['connect'], ['client', PROBE, undefined], ['client', READ, undefined], ['release']]],
]) {
    tests.push({
        name: "migrate --check fails honestly without writes on " + stage + " " + errorCode,
        run: () => withRecordingDb({ [stage]: failure(errorCode) }, ({ result, calls, errors }) => {
            assert.equal(result, 1);
            assert.deepEqual(calls, expectedCalls);
            assert.equal(errors.length, 1);
            assert.match(errors[0], /Cannot inspect migration ledger/);
            assert.match(errors[0], new RegExp(errorCode));
        }),
    });
}

for (const [description, probeRows] of [
    ['no rows', []],
    ['missing field', [{}]],
    ['non-boolean field', [{ present: 'false' }]],
]) {
    tests.push({
        name: 'migrate --check rejects a malformed ledger result: ' + description,
        run: () => withRecordingDb({ probeRows }, ({ result, calls, errors }) => {
            assert.equal(result, 1);
            assert.deepEqual(calls, [['connect'], ['client', PROBE, undefined], ['release']]);
            assert.equal(errors.length, 1);
            assert.match(errors[0], /Unexpected migration ledger probe result/);
        }),
    });
}

for (const fail of [false, true]) {
    tests.push({
        name: 'normal migrate ' + (fail ? 'rolls back a failing migration' : 'applies and records a pending migration'),
        run: () => {
            const migration = MIGRATIONS.at(-1);
            return withRecordingDb({
                apply: true,
                rows: currentRows.slice(0, -1),
                sql: migration.sql,
                applyError: fail ? failure('40001') : undefined,
            }, ({ result, calls }) => {
                assert.equal(result, fail ? 1 : 0);
                assert.deepEqual(calls[0], ['pool', 'SELECT 1', undefined]);
                assert.match(calls[1][1], /^CREATE TABLE IF NOT EXISTS schema_migrations/);
                assert.deepEqual(calls.slice(2), [
                    ['pool', READ, undefined],
                    ['connect'],
                    ['client', 'BEGIN', undefined],
                    ['client', normalize(migration.sql), undefined],
                    ...(fail ? [['client', 'ROLLBACK', undefined]] : [
                        ['client', 'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [migration.id, migrationChecksum(migration.sql)]],
                        ['client', 'COMMIT', undefined],
                    ]),
                    ['release'],
                ]);
            });
        },
    });
}

export default tests;
