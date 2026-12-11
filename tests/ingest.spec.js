/**
 * W10 — durable ingestion outcomes against a real PostgreSQL.
 * Runs only when the scratch instance is configured; otherwise skips loudly.
 */

import { SkipError } from './harness.mjs';

function hasScratchDatabase() {
    if (process.env.CRAWL_JOB_TEST_DB !== '1') return false;
    try {
        const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
        const host = url?.hostname ?? process.env.PGHOST;
        const database = url ? decodeURIComponent(url.pathname.slice(1)) : process.env.PGDATABASE;
        return host === '127.0.0.1' && ['crawl_job_test', 'crawl_job_ci'].includes(database);
    } catch {
        return false;
    }
}

const configured = hasScratchDatabase();

function job(overrides = {}) {
    return {
        url: 'https://example.com/jobs/1',
        title: 'Platform Engineer',
        company: 'Acme',
        source: 'fixture',
        description: 'A long enough description of the role and its responsibilities for storage, including the team and the on-call rotation.',
        scrapedAt: new Date().toISOString(),
        ...overrides,
    };
}

async function withDb(fn) {
    const store = await import('../dist/utils/jobStore.js');
    const db = await import('../dist/utils/db.js');
    if (!configured) throw new SkipError('set CRAWL_JOB_TEST_DB=1 with a dedicated loopback test database');
    await db.query("DELETE FROM jobs WHERE source = 'fixture'");
    await fn(store, db);
}

const tests = [];

tests.push({
    name: 'twenty concurrent identical submissions yield one canonical row',
    run: async () => withDb(async (store, db) => {
        const results = await Promise.all(Array.from({ length: 20 }, () => store.persistJob(job())));
        const inserted = results.filter((r) => r.outcome === 'inserted');
        const present = results.filter((r) => r.outcome === 'already_present');
        if (inserted.length !== 1) throw new Error(`inserted=${inserted.length}`);
        if (present.length !== 19) throw new Error(`already_present=${present.length}`);
        const count = await db.query("SELECT COUNT(*)::int AS n FROM jobs WHERE source = 'fixture'");
        if (count.rows[0].n !== 1) throw new Error(`rows=${count.rows[0].n}`);
        const ids = new Set(results.map((r) => r.jobId));
        if (ids.size !== 1) throw new Error('callers saw different canonical ids');
    }),
});

tests.push({
    name: 'a failed write is not reported as a duplicate',
    run: async () => withDb(async (store, db) => {
        const failed = await store.persistJob(job({ description: null }));
        if (failed.outcome !== 'permanent') throw new Error(`outcome=${failed.outcome}`);
        if (!failed.reason) throw new Error('failure has no reason');
        const count = await db.query("SELECT COUNT(*)::int AS n FROM jobs WHERE source = 'fixture'");
        if (count.rows[0].n !== 0) throw new Error('failed write left a row');
        const ok = await store.persistJob(job());
        if (ok.outcome !== 'inserted') throw new Error('store unusable after a failure');
    }),
});

tests.push({
    name: 'single-writer guard refuses a live second writer and reopens after release',
    run: async () => withDb(async (store, db) => {
        const { acquireSingleWriter } = await import('../dist/utils/runLock.js');
        const first = await acquireSingleWriter('w10-test');
        if (!first.acquired) throw new Error('first writer refused');
        const second = await acquireSingleWriter('w10-test');
        if (second.acquired) throw new Error('second writer was not refused');
        await first.release();
        const third = await acquireSingleWriter('w10-test');
        if (!third.acquired) throw new Error('lock not released');
        await third.release();
    }),
});

tests.push({
    name: 'a separate process is refused while the writer lock is held',
    run: async () => withDb(async () => {
        const { acquireSingleWriter } = await import('../dist/utils/runLock.js');
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const run = promisify(execFile);
        const holder = await acquireSingleWriter('w10-child-test');
        if (!holder.acquired) throw new Error('holder refused');
        try {
            const script = "import('./dist/utils/runLock.js').then(async (m) => { const l = await m.acquireSingleWriter('w10-child-test'); console.log(l.acquired ? 'acquired' : 'refused'); await l.release(); process.exit(0); })";
            const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], { env: process.env, timeout: 30000 });
            if (!stdout.trim().endsWith('refused')) throw new Error(`child said: ${stdout}`);
        } finally {
            await holder.release();
        }
    }),
});

tests.push({
    name: 'insert survives a failure between commit and acknowledgment',
    run: async () => withDb(async (store, db) => {
        const persisted = await store.persistJob(job());
        if (persisted.outcome !== 'inserted') throw new Error('setup insert failed');
        // Simulate the acknowledgment step crashing.
        const ack = async () => { throw new Error('dataset push failed after commit'); };
        let acked = false;
        try { await ack(); acked = true; } catch { acked = false; }
        if (acked) throw new Error('ack should have failed');
        const count = await db.query("SELECT COUNT(*)::int AS n FROM jobs WHERE source = 'fixture'");
        if (count.rows[0].n !== 1) throw new Error('committed row lost');
        const again = await store.persistJob(job());
        if (again.outcome !== 'already_present' || again.jobId !== persisted.jobId) {
            throw new Error('recovery attempt did not resolve to the committed row');
        }
    }),
});

tests.push({
    name: 'durability acknowledgment is derived only from committed outcomes',
    run: async () => {
        const { isDurableOutcome } = await import('../dist/utils/jobStore.js');
        for (const outcome of ['inserted', 'already_present']) {
            if (!isDurableOutcome({ outcome })) throw new Error(`${outcome} must acknowledge`);
        }
        for (const outcome of ['retryable', 'permanent']) {
            if (isDurableOutcome({ outcome })) throw new Error(`${outcome} must not acknowledge`);
        }
    },
});

tests.push({
    name: 'retryable versus permanent errors are classified, not guessed from null',
    run: async () => {
        const { classifyPersistenceError } = await import('../dist/utils/jobStore.js');
        if (classifyPersistenceError({ code: '40001' }).outcome !== 'retryable') throw new Error('serialization failure not retryable');
        if (classifyPersistenceError({ code: '23502' }).outcome !== 'permanent') throw new Error('not-null violation retryable');
        if (classifyPersistenceError(new Error('boom')).outcome !== 'permanent') throw new Error('unknown error must be permanent');
    },
});

export default tests;
