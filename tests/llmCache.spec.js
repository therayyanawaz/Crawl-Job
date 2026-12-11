/** W28 — cache entries are scoped, versioned and recoverable. */

const tests = [];

async function withCache(fn) {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawljob-cache-'));
    const previous = process.cwd();
    const previousStorage = process.env.CRAWLEE_STORAGE_DIR;
    process.env.CRAWLEE_STORAGE_DIR = path.join(dir, 'storage');
    process.chdir(dir);
    try {
        const mod = await import('../dist/utils/llmCache.js?v=' + Date.now() + Math.random());
        return await fn(mod, fs, path, dir);
    } finally {
        process.chdir(previous);
        if (previousStorage === undefined) delete process.env.CRAWLEE_STORAGE_DIR;
        else process.env.CRAWLEE_STORAGE_DIR = previousStorage;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const scope = (over = {}) => ({ provider: 'openai', modelId: 'gpt-4o', promptVersion: 'extract-v1', ...over });

tests.push({
    name: 'a write is read back only under the same scope',
    run: async () => {
        await withCache(async (cache) => {
            cache.setCachedResult('<html>page</html>', [{ title: 'A' }], scope());
            const hit = cache.getCachedResult('<html>page</html>', scope());
            if (!hit.hit || !hit.entry) throw new Error('miss after write: ' + hit.reason);
            if (hit.entry.jobs[0].title !== 'A') throw new Error('wrong payload');

            const otherModel = cache.getCachedResult('<html>page</html>', scope({ modelId: 'gpt-4.1' }));
            if (otherModel.hit) throw new Error('a different model received another model\'s extraction');
            if (otherModel.reason !== 'miss') throw new Error('unexpected reason ' + otherModel.reason);

            const otherPrompt = cache.getCachedResult('<html>page</html>', scope({ promptVersion: 'extract-v2' }));
            if (otherPrompt.hit) throw new Error('a prompt change did not invalidate the cache');
        });
    },
});

tests.push({
    name: 'a corrupt entry is quarantined, not trusted',
    run: async () => {
        await withCache(async (cache, fs, path, dir) => {
            const key = cache.cacheKey('<html>x</html>', scope());
            fs.mkdirSync(path.join(dir, 'storage', 'llm-cache'), { recursive: true });
            const file = path.join(dir, 'storage', 'llm-cache', key + '.json');
            fs.writeFileSync(file, '{ not json');
            const result = cache.getCachedResult('<html>x</html>', scope());
            if (result.hit) throw new Error('corrupt entry served');
            if (result.reason !== 'corrupt') throw new Error(result.reason);
            if (fs.existsSync(file)) throw new Error('corrupt entry left in place');
        });
    },
});

tests.push({
    name: 'an entry from an older schema is invalidated',
    run: async () => {
        await withCache(async (cache, fs, path, dir) => {
            const key = cache.cacheKey('<html>y</html>', scope());
            const file = path.join(dir, 'storage', 'llm-cache', key + '.json');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify({ jobs: [{ title: 'old' }], cachedAt: Date.now(), provider: 'openai', modelId: 'gpt-4o' }));
            const result = cache.getCachedResult('<html>y</html>', scope());
            if (result.hit) throw new Error('unversioned entry served');
            if (result.reason !== 'version-mismatch') throw new Error(result.reason);
        });
    },
});

tests.push({
    name: 'an expired entry is a miss and prune removes it',
    run: async () => {
        await withCache(async (cache, fs, path, dir) => {
            const key = cache.cacheKey('<html>z</html>', scope());
            const file = path.join(dir, 'storage', 'llm-cache', key + '.json');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify({
                schemaVersion: cache.CACHE_SCHEMA_VERSION,
                scope: scope(),
                jobs: [{ title: 'stale' }],
                cachedAt: Date.now() - 1000 * 60 * 60 * 48,
                provider: 'openai',
                modelId: 'gpt-4o',
            }));
            const result = cache.getCachedResult('<html>z</html>', scope());
            if (result.hit || result.reason !== 'expired') throw new Error('expired entry served: ' + result.reason);
            const pruned = cache.pruneCache();
            if (pruned.removed < 1) throw new Error('prune removed nothing');
            if (fs.existsSync(file)) throw new Error('expired file remains');
        });
    },
});

tests.push({
    name: 'writes are atomic and leave no temporary files',
    run: async () => {
        await withCache(async (cache, fs, path, dir) => {
            cache.setCachedResult('<html>a</html>', [{ title: 'A' }], scope());
            const files = fs.readdirSync(path.join(dir, 'storage', 'llm-cache'));
            if (files.some((f) => f.includes('.tmp'))) throw new Error('temporary file left behind: ' + files.join(','));
            if (files.length !== 1) throw new Error('expected one entry, got ' + files.length);
        });
    },
});

tests.push({
    name: 'the extractor scopes its cache by provider, model and prompt version',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/services/llmExtractor.ts', 'utf8');
        if (!/EXTRACTION_PROMPT_VERSION/.test(source)) throw new Error('prompt version missing');
        if (!/getCachedResult\(html, cacheScope\)/.test(source)) throw new Error('read is not scoped');
        if (!/setCachedResult\(html, grounded\.accepted, cacheScope\)/.test(source)) throw new Error('write is not scoped');
    },
});

export default tests;
