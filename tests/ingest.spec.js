/**
 * W10 — durable ingestion outcomes against a real PostgreSQL.
 * Runs only when the scratch instance is configured; otherwise skips loudly.
 */

import { SkipError } from './harness.mjs';

const configured = process.env.PGHOST === '127.0.0.1' && process.env.PGPORT === '55432';

function job(overrides = {}) {
    return {
        url: 'https://example.com/jobs/1',
        title: 'Platform Engineer',
        company: 'Acme',
        source: 'fixture',
        description: 'Long enough description of the role and its responsibilities for storage.',
        scrapedAt: new Date().toISOString(),
        ...overrides,
    };
}

async function withDb(fn) {
    const store = await import('../dist/utils/jobStore.js');
    const db = await import('../dist/utils/db.js');
    if (!configured) throw new SkipError('scratch PostgreSQL not configured (PGHOST/PGPORT)');
    await db.query('DELETE FROM jobs');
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
        const count = await db.query('SELECT COUNT(*)::int AS n FROM jobs');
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
        const count = await db.query('SELECT COUNT(*)::int AS n FROM jobs');
        if (count.rows[0].n !== 0) throw new Error('failed write left a row');
        const ok = await store.persistJob(job());
        if (ok.outcome !== 'inserted') throw new Error('store unusable after a failure');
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
