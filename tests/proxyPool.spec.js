/** W25 — the live proxy pool selects, quarantines and recovers. */

const tests = [];

function makePool(urls, options) {
    return import('../dist/utils/proxyPool.js').then((m) => new m.ProxyPool(urls, options));
}

tests.push({
    name: 'selection round-robins over available proxies',
    run: async () => {
        const pool = await makePool(['http://a.test:1', 'http://b.test:2']);
        const picks = new Set([pool.choose(), pool.choose(), pool.choose(), pool.choose()]);
        if (picks.size !== 2) throw new Error('rotation did not cover both: ' + [...picks].join(','));
    },
});

tests.push({
    name: 'a failed proxy is quarantined, not selected, and returns after backoff',
    run: async () => {
        let clock = 1_000;
        const pool = await makePool(['http://a.test:1', 'http://b.test:2'], { now: () => clock, baseBackoffMs: 1000, maxBackoffMs: 8000 });
        pool.recordFailure('http://a.test:1');
        for (let i = 0; i < 6; i++) {
            if (pool.choose() === 'http://a.test:1') throw new Error('quarantined proxy was selected');
        }
        clock += 1001;
        const recovered = new Set(Array.from({ length: 4 }, () => pool.choose()));
        if (!recovered.has('http://a.test:1')) throw new Error('proxy never returned after backoff');
    },
});

tests.push({
    name: 'backoff doubles and a repeatedly failing proxy is dropped',
    run: async () => {
        let clock = 0;
        const pool = await makePool(['http://a.test:1'], { now: () => clock, baseBackoffMs: 1000, maxConsecutiveFailures: 3 });
        pool.recordFailure('http://a.test:1');
        const first = pool.stats().down;
        if (first !== 1) throw new Error('not quarantined');
        clock += 1001;
        const again = new Set(Array.from({ length: 2 }, () => pool.choose()));
        if (!again.has('http://a.test:1')) throw new Error('did not recover after the first backoff');
        pool.recordFailure('http://a.test:1');
        clock += 1001;
        if (pool.choose() !== null) throw new Error('second backoff did not extend the quarantine');
        clock += 1001;
        pool.recordFailure('http://a.test:1');
        if (pool.size !== 0) throw new Error('proxy survived the maximum failure count');
        if (pool.stats().dropped !== 1) throw new Error('drop not counted');
    },
});

tests.push({
    name: 'a success clears the quarantine and consecutive-failure count',
    run: async () => {
        let clock = 0;
        const pool = await makePool(['http://a.test:1'], { now: () => clock, baseBackoffMs: 1000, maxConsecutiveFailures: 2 });
        pool.recordFailure('http://a.test:1');
        clock += 1001;
        pool.recordSuccess('http://a.test:1');
        pool.recordFailure('http://a.test:1');
        if (pool.size !== 1) throw new Error('a single new failure dropped a proxy that had recovered');
    },
});

tests.push({
    name: 'the pool reports when it needs a refill and merges without losing history',
    run: async () => {
        const pool = await makePool(['http://a.test:1'], { minCount: 2 });
        pool.recordFailure('http://a.test:1');
        if (!pool.needsRefill()) throw new Error('under-minimum pool did not ask for a refill');
        const added = pool.add(['http://a.test:1', 'http://b.test:2']);
        if (added !== 1) throw new Error('added=' + added);
        if (pool.size !== 2) throw new Error('size=' + pool.size);
    },
});

tests.push({
    name: 'proxy statistics never expose credentials',
    run: async () => {
        const { ProxyPool, maskProxyUrl } = await import('../dist/utils/proxyPool.js');
        const pool = new ProxyPool(['http://user:secret@proxy.test:8080'], {});
        const rendered = JSON.stringify(pool.stats());
        if (rendered.includes('secret') || rendered.includes('user:')) throw new Error('credentials leaked into stats');
        if (!maskProxyUrl('http://user:secret@proxy.test:8080').includes('***')) throw new Error('masking not applied');
        if (maskProxyUrl('not a url') !== '[invalid proxy url]') throw new Error('invalid url echoed back');
    },
});

tests.push({
    name: 'the orchestrator reads from the live pool and credits real outcomes',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/main.ts', 'utf8');
        if (!/newUrlFunction:/.test(source)) throw new Error('selection does not read the live pool');
        if (/proxyUrls: validPool\.map/.test(source)) throw new Error('a stale startup snapshot is still passed to Crawlee');
        if (!/proxyPool\.recordFailure\(usedProxy\)/.test(source)) throw new Error('failures are not credited to the proxy');
        if (!/proxyPool\.recordSuccess\(usedProxy\)/.test(source)) throw new Error('successes are not credited to the proxy');
    },
});

export default tests;
