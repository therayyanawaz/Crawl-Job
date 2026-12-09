/** W30 — one application contract and one transactional writer. */

const tests = [];

async function openStore() {
    const { DatabaseSync } = await import('node:sqlite');
    const store = await import('../dist/utils/applicationStore.js');
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(store.SCHEMA_SQL);
    return { db, store };
}

const record = (over = {}) => ({
    id: 1, pos: 0, date: '2026-01-02', company: 'Acme', role: 'SWE',
    score: '4/5', status: 'Evaluated', pdf: '❌', report: '005', notes: '', ...over,
});

tests.push({
    name: 'valid records are written and read back exactly',
    run: async () => {
        const { db, store } = await openStore();
        const result = store.writeApplications(db, [record(), record({ id: 2, pos: 1, company: 'Beta' })], { today: '2026-01-03' });
        if (result.written !== 2) throw new Error('written=' + result.written);
        if (result.rejected.length !== 0) throw new Error(JSON.stringify(result.rejected));
        const rows = db.prepare('SELECT id, company, status FROM applications ORDER BY id').all();
        if (rows.length !== 2) throw new Error('rows=' + rows.length);
        if (rows[1].company !== 'Beta') throw new Error('wrong row content');
        const mode = db.prepare("SELECT value FROM meta WHERE key = 'contract_version'").get();
        if (!mode || mode.value !== String(store.APPLICATION_CONTRACT_VERSION)) throw new Error('contract version not recorded');
        db.close();
    },
});

tests.push({
    name: 'invalid records are rejected before the transaction, never written',
    run: async () => {
        const { db, store } = await openStore();
        const result = store.writeApplications(db, [
            record({ id: 1 }),
            record({ id: 2, date: '02/01/2026' }),
            record({ id: 3, company: 'Acme | Injected' }),
            record({ id: 4, role: 'broken\nline' }),
            record({ id: 0 }),
        ]);
        if (result.written !== 1) throw new Error('written=' + result.written);
        const rows = db.prepare('SELECT id FROM applications').all();
        if (rows.length !== 1) throw new Error('invalid records reached the table: ' + rows.length);
        const fields = new Set(result.rejected.map((r) => r.field));
        for (const field of ['date', 'company', 'role', 'id']) {
            if (!fields.has(field)) throw new Error('no issue reported for ' + field);
        }
        db.close();
    },
});

tests.push({
    name: 'a failure mid-write rolls the index back, leaving the previous state intact',
    run: async () => {
        const { db, store } = await openStore();
        store.writeApplications(db, [record({ id: 1, company: 'Original' })]);
        // Force a constraint failure inside the transaction.
        let threw = false;
        try {
            store.writeApplications(db, [record({ id: 1, company: 'First' }), record({ id: 1, company: 'Duplicate' })]);
            threw = true;
        } catch {
            threw = false;
        }
        if (threw) throw new Error('a primary key conflict did not raise');
        const rows = db.prepare('SELECT id, company FROM applications').all();
        if (rows.length !== 1 || rows[0].company !== 'Original') {
            throw new Error('rollback left a partial index: ' + JSON.stringify(rows));
        }
        db.close();
    },
});

tests.push({
    name: 'status history survives a rebuild and records only real transitions',
    run: async () => {
        const { db, store } = await openStore();
        store.writeApplications(db, [record({ id: 1, status: 'Evaluated' })], { today: '2026-01-03' });
        store.writeApplications(db, [record({ id: 1, status: 'Evaluated' })], { today: '2026-01-04' });
        store.writeApplications(db, [record({ id: 1, status: 'Applied' })], { today: '2026-01-05' });
        const events = db.prepare('SELECT status, date FROM status_events WHERE app_id = 1 ORDER BY id').all();
        if (events.length !== 2) throw new Error('events=' + JSON.stringify(events));
        if (events[1].status !== 'Applied' || events[1].date !== '2026-01-05') throw new Error(JSON.stringify(events));
        db.close();
    },
});

tests.push({
    name: 'normalization removes pipes and control characters without losing text',
    run: async () => {
        const { normalizeApplication, validateApplication, toMarkdownRow } = await import('../dist/utils/applicationStore.js');
        const normalized = normalizeApplication({ id: 7, pos: 0, date: '2026-01-02', company: 'A|B\u0007', role: 'Role\nTwo', status: 'Evaluated' });
        if (normalized.company.includes('|')) throw new Error('pipe survived normalization');
        if (normalized.role.includes('\n')) throw new Error('newline survived normalization');
        if (validateApplication(normalized).length !== 0) throw new Error(JSON.stringify(validateApplication(normalized)));
        const row = toMarkdownRow(normalized);
        const cells = row.split('|').slice(1, -1).map((c) => c.trim());
        if (cells.length !== 9) throw new Error('expected 9 cells, got ' + cells.length + ': ' + row);
    },
});

tests.push({
    name: 'the tracker syncs only through the shared writer and schema',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/applicationTracker.ts', 'utf8');
        if (!/writeApplications\(db as any, apps/.test(source)) throw new Error('tracker bypasses the shared writer');
        if (/INSERT INTO applications \(id, pos/.test(source)) throw new Error('tracker still carries its own INSERT');
        if (!/db\.exec\(SCHEMA_SQL\)/.test(source)) throw new Error('tracker has its own schema copy');
    },
});

export default tests;
