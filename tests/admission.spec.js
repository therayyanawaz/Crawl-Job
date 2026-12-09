/** W24 — domain admission is atomic, leased and cooled down. */

const tests = [];

function fresh() {
    return import('../dist/utils/domainQueue.js');
}

tests.push({
    name: 'concurrent admissions never exceed the per-domain concurrency cap',
    run: async () => {
        const q = await fresh();
        await q.resetCounters();
        const domain = 'concurrency.example';
        const results = await Promise.all(Array.from({ length: 12 }, () => q.acquire(domain, { leaseMs: 30_000 })));
        const granted = results.filter((r) => r.granted);
        const config = (await import('../dist/config/rateLimits.js')).getRateLimitConfig(domain);
        if (granted.length !== config.maxConcurrentPerDomain) {
            throw new Error('granted ' + granted.length + ' of cap ' + config.maxConcurrentPerDomain);
        }
        for (const r of results.filter((x) => !x.granted)) {
            if (r.reason !== 'concurrency' && r.reason !== 'rate-limit') throw new Error('wrong reason ' + r.reason);
        }
        await q.resetCounters();
    },
});

tests.push({
    name: 'an expired lease frees its slot without a release call',
    run: async () => {
        const q = await fresh();
        await q.resetCounters();
        const domain = 'lease.example';
        const first = await q.acquire(domain, { leaseMs: 1000 });
        if (!first.granted) throw new Error('first lease refused');
        // Simulate a page that never closed: wait past the lease, then retry.
        const config = (await import('../dist/config/rateLimits.js')).getRateLimitConfig(domain);
        const held = [first];
        for (let i = 1; i < config.maxConcurrentPerDomain; i++) held.push(await q.acquire(domain, { leaseMs: 1000 }));
        const blocked = await q.acquire(domain, { leaseMs: 1000 });
        if (blocked.granted) throw new Error('cap not enforced');
        await new Promise((r) => setTimeout(r, 1100));
        const afterExpiry = await q.acquire(domain, { leaseMs: 1000 });
        if (!afterExpiry.granted) throw new Error('expired lease still holds the slot: ' + afterExpiry.reason);
        await q.resetCounters();
    },
});

tests.push({
    name: 'release is idempotent and only frees the granted lease',
    run: async () => {
        const q = await fresh();
        await q.resetCounters();
        const domain = 'release.example';
        const a = await q.acquire(domain, { leaseMs: 30_000 });
        const b = await q.acquire(domain, { leaseMs: 30_000 });
        q.release(a.leaseId);
        q.release(a.leaseId);
        q.release(null);
        q.release('does-not-exist');
        const stats = await q.getDomainStats(domain);
        if (stats.activeConcurrent !== 1) throw new Error('active=' + stats.activeConcurrent + ' (double release?)');
        q.release(b.leaseId);
        const done = await q.getDomainStats(domain);
        if (done.activeConcurrent !== 0) throw new Error('active after both releases=' + done.activeConcurrent);
        await q.resetCounters();
    },
});

tests.push({
    name: 'a cooldown blocks every caller until it lifts',
    run: async () => {
        const q = await fresh();
        await q.resetCounters();
        const domain = 'cooldown.example';
        q.startCooldown(domain, 40);
        const blocked = await q.acquire(domain, { leaseMs: 1000 });
        if (blocked.granted) throw new Error('admitted during cooldown');
        if (blocked.reason !== 'cooldown') throw new Error('reason=' + blocked.reason);
        if (!(blocked.retryAfterMs > 0)) throw new Error('no retry hint');
        const stats = await q.getDomainStats(domain);
        if (stats.cooldownUntil === null) throw new Error('stats do not report the cooldown');
        await new Promise((r) => setTimeout(r, 60));
        const allowed = await q.acquire(domain, { leaseMs: 1000 });
        if (!allowed.granted) throw new Error('cooldown never lifted');
        await q.resetCounters();
    },
});

tests.push({
    name: 'the navigation hook admits through acquire() and releases the granted lease',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/main.ts', 'utf8');
        if (!/acquire\(domain, \{ leaseMs:/.test(source)) throw new Error('hook still uses the check-then-record race');
        if (!/release\(userData\.__domainQueueLease/.test(source)) throw new Error('hook does not release the granted lease');
        if (!/startCooldown\(domain, 60_000\)/.test(source)) throw new Error('429 does not cool the domain down');
        if (!/startCooldown\(domain, 5 \* 60_000\)/.test(source)) throw new Error('403 does not cool the domain down');
    },
});

export default tests;
