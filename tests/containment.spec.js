/**
 * tests/containment.spec.js
 *
 * Regression tests for the containment and truthfulness repairs:
 *
 *   1. Serper has no embedded credential and sends no request when unconfigured.
 *   2. LLM credentials come only from the selected provider's own variable.
 *   3. Unknown LLM providers fail closed instead of silently using Ollama.
 *   4. MODEL_ID environment override wins over .env.modelselect.
 *   5. Numeric LLM settings are bounded.
 *   6. Retention windows are validated (fail closed).
 *   7. Salary parsing is currency/period aware.
 *   8. Secrets are redacted from logs.
 *   9. JSearch never resends a throttled key and preserves cooldown state.
 *  10. Preflight reports the running runtime against package engines.
 */

import { SkipError } from './harness.mjs';

const tests = [];

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    }
}

/** Installs a counting fetch stub and always restores the original. */
async function withFetchStub(handler, fn) {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return handler(String(url), init, calls.length);
    };
    try {
        await fn(calls);
    } finally {
        globalThis.fetch = original;
    }
}

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

// ─── 1. Serper ────────────────────────────────────────────────────────────────

tests.push({
    name: 'serper sends no request and reports misconfigured without SERPER_API_KEY',
    run: async () => {
        const { fetchSerperJobs } = await import('../dist/sources/serperApi.js');
        const saved = process.env.SERPER_API_KEY;
        delete process.env.SERPER_API_KEY;
        try {
            await withFetchStub(
                () => jsonResponse({ jobs: [] }),
                async (calls) => {
                    const result = await fetchSerperJobs({ keywords: 'engineer' });
                    assertEqual(calls.length, 0, 'no HTTP request may be sent without a key');
                    assertEqual(result.status, 'misconfigured', 'outcome must be misconfigured');
                    assertEqual(result.jobs.length, 0, 'no jobs on a misconfigured source');
                    assert(result.error?.includes('SERPER_API_KEY'), 'error names the missing variable');
                }
            );
        } finally {
            if (saved !== undefined) process.env.SERPER_API_KEY = saved;
        }
    },
});

test_noEmbeddedSerperKey: {
    const source = await import('node:fs').then((fs) =>
        fs.readFileSync(new URL('../src/sources/serperApi.ts', import.meta.url), 'utf8'));
    // A 40-hex literal inside the Serper source is a bundled credential.
    assert(!/[0-9a-f]{32,}/i.test(source.replace(/\/\*[\s\S]*?\*\//g, '')),
        'serperApi.ts must not contain an embedded credential literal');
}

// ─── 2-5. LLM configuration ───────────────────────────────────────────────────

tests.push({
    name: 'LLM credentials resolve only from the selected provider variable',
    run: async () => {
        const { loadLLMConfig } = await import('../dist/utils/modelSelectBridge.js');
        const saved = { ...process.env };
        try {
            process.env.MODEL_ID = 'groq/llama-3.3-70b';
            delete process.env.GROQ_API_KEY;
            process.env.OPENAI_API_KEY = 'sk-openai-should-not-be-used';
            const config = loadLLMConfig();
            assertEqual(config.provider, 'groq', 'selected provider is groq');
            assertEqual(config.apiKey, null, 'another provider credential must not be used');
            assert(config.configError?.includes('GROQ_API_KEY'), 'missing key is reported');

            process.env.GROQ_API_KEY = 'gsk-provider-specific';
            const withKey = loadLLMConfig();
            assertEqual(withKey.apiKey, 'gsk-provider-specific', 'the provider key is used');
            assertEqual(withKey.configError, null, 'no configuration error when the key exists');
        } finally {
            process.env = saved;
        }
    },
});

tests.push({
    name: 'unknown LLM provider fails closed instead of falling back to Ollama',
    run: async () => {
        const { loadLLMConfig } = await import('../dist/utils/modelSelectBridge.js');
        const saved = { ...process.env };
        try {
            process.env.MODEL_ID = 'totally-made-up/model-x';
            const config = loadLLMConfig();
            assertEqual(config.provider, 'totally-made-up', 'provider is not silently replaced');
            assert(config.configError?.includes('unknown provider'), 'configError names the problem');
        } finally {
            process.env = saved;
        }
    },
});

tests.push({
    name: 'MODEL_ID environment variable overrides .env.modelselect',
    run: async () => {
        const { loadLLMConfig } = await import('../dist/utils/modelSelectBridge.js');
        const saved = { ...process.env };
        try {
            process.env.MODEL_ID = 'ollama/env-wins';
            const config = loadLLMConfig();
            assertEqual(config.provider, 'ollama', 'ollama provider parsed');
            assertEqual(config.modelId, 'ollama/env-wins', 'environment value wins');
        } finally {
            process.env = saved;
        }
    },
});

tests.push({
    name: 'invalid numeric LLM limits fall back to bounded defaults with a warning',
    run: async () => {
        const { loadLLMConfig } = await import('../dist/utils/modelSelectBridge.js');
        const saved = { ...process.env };
        try {
            process.env.MODEL_ID = 'ollama/test';
            process.env.LLM_TIMEOUT_MS = '-5';
            process.env.LLM_TEMPERATURE = 'NaN';
            process.env.LLM_MAX_TOKENS = 'Infinity';
            const config = loadLLMConfig();
            assertEqual(config.timeoutMs, 120_000, 'timeout falls back');
            assertEqual(config.temperature, 0, 'temperature falls back');
            assertEqual(config.maxTokens, 4096, 'max tokens falls back');
            assert(config.configError?.includes('LLM_TIMEOUT_MS'), 'fallbacks are reported');
        } finally {
            process.env = saved;
        }
    },
});

// ─── 6. Retention validation ──────────────────────────────────────────────────

tests.push({
    name: 'retention windows reject NaN, negatives, fractions and nonsense',
    run: async () => {
        const { validateRetentionDays, InvalidRetentionError } = await import('../dist/utils/retention.js');
        for (const bad of [NaN, Infinity, -1, 1.5, 'abc', '', null, undefined, {}, 100_000]) {
            let threw = false;
            try {
                validateRetentionDays(bad, 'test window');
            } catch (err) {
                threw = err instanceof InvalidRetentionError;
            }
            assert(threw, `${JSON.stringify(bad)} must be rejected`);
        }
        assertEqual(validateRetentionDays('90'), 90, 'a numeric string is accepted');
        assertEqual(validateRetentionDays(0), 0, 'zero is an explicit valid value');
    },
});

// ─── 7. Compensation ──────────────────────────────────────────────────────────

tests.push({
    name: 'LPA ranges annualise to rupees',
    run: async () => {
        const { parseCompensation } = await import('../dist/utils/compensation.js');
        const parsed = parseCompensation('₹12 - 18 LPA');
        assert(parsed, 'LPA range must parse');
        assertEqual(parsed.period, 'year', 'LPA implies per annum');
        assertEqual(parsed.annualMin, 1_200_000, 'lower bound');
        assertEqual(parsed.annualMax, 1_800_000, 'upper bound');
        assertEqual(parsed.currency, 'INR', 'currency detected');
    },
});

tests.push({
    name: 'monthly salary is annualised, not treated as annual',
    run: async () => {
        const { parseCompensation, checkCompensationBounds } = await import('../dist/utils/compensation.js');
        const parsed = parseCompensation('₹30,000 per month');
        assert(parsed, 'monthly salary must parse');
        assertEqual(parsed.annualMin, 360_000, '30k/month is 360k/year');
        const tooLow = checkCompensationBounds(parsed, { min: 500_000, currency: 'INR' });
        assertEqual(tooLow.outcome, 'fail', 'monthly 30k is below a 5L minimum');
    },
});

tests.push({
    name: 'experience years are never mistaken for compensation',
    run: async () => {
        const { parseCompensation } = await import('../dist/utils/compensation.js');
        assertEqual(parseCompensation('3-5 years of experience required'), null, 'years are not salary');
        assertEqual(parseCompensation('5 openings'), null, 'counts are not salary');
    },
});

tests.push({
    name: 'unknown currency or period is not used to reject a job',
    run: async () => {
        const { parseCompensation, checkCompensationBounds } = await import('../dist/utils/compensation.js');
        const usd = parseCompensation('$80,000 - $120,000 per year');
        assertEqual(checkCompensationBounds(usd, { min: 2_000_000, currency: 'INR' }).outcome, 'pass',
            'currencies are not compared without conversion');
        const noPeriod = parseCompensation('₹ 8,00,000');
        assertEqual(checkCompensationBounds(noPeriod, { min: 900_000, currency: 'INR' }).outcome, 'pass',
            'an unknown period is not compared');
    },
});

// ─── 8. Redaction ─────────────────────────────────────────────────────────────

tests.push({
    name: 'redaction removes URL credentials, secret query params and token shapes',
    run: async () => {
        const { redactText, redactUrl, isSecretName } = await import('../dist/utils/redact.js');
        const proxied = redactUrl('http://user:pass@proxy.example:8080/');
        assert(!proxied.includes('user'), 'username removed');
        assert(!proxied.includes('pass'), 'password removed');
        const keyed = redactUrl('https://api.example.com/v1?key=AIzaSUPERSECRET&page=2');
        assert(!keyed.includes('SUPERSECRET'), 'api key query param removed');
        assert(keyed.includes('page=2'), 'harmless params preserved');
        assertEqual(redactText('token sk-abcdefgh12345678 leaked').includes('abcdefgh'), false, 'token shape redacted');
        assert(isSecretName('SERPER_API_KEY'), 'secret names are recognised');
        assertEqual(isSecretName('location'), false, 'non-secret names are not');
    },
});

// ─── 9. JSearch quota discipline ──────────────────────────────────────────────

tests.push({
    name: 'JSearch moves to the next key after 429 and never resends a cooling key',
    run: async () => {
        const { fetchJSearchJobs, resetJSearchKeyRotation } = await import('../dist/sources/jsearchApi.js');
        const saved = { ...process.env };
        resetJSearchKeyRotation();
        const sentKeys = [];
        try {
            process.env.JSEARCH_API_KEY = 'key-aaaa';
            process.env.JSEARCH_API_KEYS_ROTATION = 'key-bbbb';
            delete process.env.JSEARCH_KEY_COOLDOWN_MS;

            await withFetchStub(
                (_url, init) => {
                    sentKeys.push(init.headers['x-rapidapi-key']);
                    return new Response('quota exceeded', { status: 429 });
                },
                async () => {
                    const result = await fetchJSearchJobs({ keywords: 'engineer', maxResults: 10 });
                    assertEqual(result.status, 'rate_limited', 'outcome is rate limited');
                    assertEqual(sentKeys.length, 2, 'each configured key attempted once');
                    assertEqual(sentKeys[0] !== sentKeys[1], true, 'the two attempts used different keys');

                    // Cooldowns persist: a later call must send nothing.
                    const second = await fetchJSearchJobs({ keywords: 'engineer' });
                    assertEqual(sentKeys.length, 2, 'no key is resent while cooling down');
                    assertEqual(second.status, 'rate_limited', 'still rate limited');
                }
            );
        } finally {
            process.env = saved;
            resetJSearchKeyRotation();
        }
    },
});

tests.push({
    name: 'JSearch is misconfigured (not empty-success) without credentials',
    run: async () => {
        const { fetchJSearchJobs, resetJSearchKeyRotation } = await import('../dist/sources/jsearchApi.js');
        const saved = { ...process.env };
        resetJSearchKeyRotation();
        try {
            delete process.env.JSEARCH_API_KEY;
            delete process.env.JSEARCH_API_KEYS_ROTATION;
            await withFetchStub(
                () => jsonResponse({ data: [] }),
                async (calls) => {
                    const result = await fetchJSearchJobs({ keywords: 'engineer' });
                    assertEqual(calls.length, 0, 'no request without a key');
                    assertEqual(result.status, 'misconfigured', 'explicit misconfigured outcome');
                }
            );
        } finally {
            process.env = saved;
            resetJSearchKeyRotation();
        }
    },
});

tests.push({
    name: 'archive cleanup preview preserves every fixture byte',
    run: async () => {
        const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync } = await import('node:fs');
        const { createHash } = await import('node:crypto');
        const { tmpdir } = await import('node:os');
        const { join, resolve } = await import('node:path');
        const dir = mkdtempSync(join(tmpdir(), 'crawl-cleanup-'));
        try {
            const archives = join(dir, 'storage', 'archives');
            mkdirSync(archives, { recursive: true });
            const archivePath = join(archives, '2020-01-01.tar.gz');
            writeFileSync(archivePath, Buffer.from('fixture-archive-bytes'));
            const old = new Date('2020-01-01T00:00:00Z');
            utimesSync(archivePath, old, old);
            const before = createHash('sha256').update(readFileSync(archivePath)).digest('hex');

            const { pathToFileURL } = await import('node:url');
            const cleanupUrl = pathToFileURL(resolve('dist', 'utils', 'cleanup.js')).href;
            const script = [
                `import { cleanupArchives } from '${cleanupUrl}';`,
                'const result = await cleanupArchives(1, true);',
                'process.stdout.write("\\nRESULT:" + JSON.stringify(result));',
            ].join('\n');
            writeFileSync(join(dir, 'probe.mjs'), script);

            const { spawnSync } = await import('node:child_process');
            const run = spawnSync(process.execPath, ['probe.mjs'], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
            assertEqual(run.status, 0, `cleanup preview failed: ${run.stderr}`);
            assert(existsSync(archivePath), 'preview must not delete the archive');
            const after = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
            assertEqual(after, before, 'preview must not modify archive bytes');
            const match = run.stdout.match(/RESULT:(\{.*\})/);
            assert(match, 'preview emits a machine-readable result');
            assertEqual(JSON.parse(match[1]).deletedArchives, 0, 'preview deletes nothing');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

tests.push({
    name: 'a live re-observation reopens a soft-closed job and transient verdicts never touch closure',
    run: async () => {
        const { livenessUpdateStatement } = await import('../dist/utils/livenessChecker.js');

        const reopened = livenessUpdateStatement('live', 'apply button', 7);
        assert(reopened.sql.includes('closed_at = NULL'), 'live update must clear closed_at');
        assert(reopened.sql.includes('closure_reason = NULL'), 'live update must clear the reason');
        assertEqual(reopened.params[0], 7, 'live update keys on the row id');

        const closed = livenessUpdateStatement('expired', 'x'.repeat(900), 9);
        assert(closed.sql.includes('COALESCE(closed_at, NOW())'), 'expiry must not overwrite the first closure time');
        assertEqual(String(closed.params[0]).length, 500, 'reason is bounded');

        for (const status of ['rate_limited', 'unavailable', 'bot_challenge', 'uncertain']) {
            const transient = livenessUpdateStatement(status, 'temp', 3);
            assert(!transient.sql.includes('closed_at'), `${status} must not touch closed_at`);
            assert(!transient.sql.includes('closure_reason'), `${status} must not touch closure_reason`);
        }
    },
});

// ─── 9b. Liveness and batch safety ───────────────────────────────────────────

tests.push({
    name: 'liveness never treats throttling or server errors as closure evidence',
    run: async () => {
        const { classifyLiveness } = await import('../dist/utils/livenessChecker.js');
        const base = { pageTitle: '', bodyText: '', pageUrl: 'https://example.com/jobs/1' };
        assertEqual(classifyLiveness({ ...base, statusCode: 429 }).status, 'rate_limited', '429 is rate limited');
        assertEqual(classifyLiveness({ ...base, statusCode: 503 }).status, 'uncertain', '503 is temporary, not closure');
        assertEqual(classifyLiveness({ ...base, statusCode: 500 }).status, 'unavailable', '500 is a server failure');
        assertEqual(classifyLiveness({ ...base, statusCode: 504 }).status, 'unavailable', '504 is a server failure');
        assertEqual(classifyLiveness({ ...base, statusCode: 503, bodyText: 'captcha challenge' }).status, 'bot_challenge', '503 challenge is a block');
        assertEqual(classifyLiveness({ ...base, statusCode: 404 }).status, 'expired', '404 is expiry');
        assertEqual(classifyLiveness({ ...base, statusCode: 403 }).status, 'bot_challenge', '403 is a block');
    },
});

tests.push({
    name: 'livenessChecker contains no destructive DELETE of jobs',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync(new URL('../src/utils/livenessChecker.ts', import.meta.url), 'utf8');
        assert(!/DELETE\s+FROM\s+jobs/i.test(source), 'liveness must soft-close, never delete job rows');
        assert(/closed_at/.test(source), 'expiry records a closed_at timestamp');
    },
});

tests.push({
    name: 'a failed page fetch exits 1 and persists the entry for retry',
    run: async () => {
        const { spawnSync } = await import('node:child_process');
        const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { loadState } = await import('../dist/utils/batchJob.js');
        const dir = mkdtempSync(join(tmpdir(), 'crawl-batch-'));
        try {
            const url = 'https://batch-fixture.invalid/jobs/1';
            const input = `url\ttitle\tcompany\n${url}\tEngineer\tAcme\n`;
            writeFileSync(join(dir, 'input.tsv'), input);
            const result = spawnSync(process.execPath, [
                '--import', new URL('./fixtures/batch-http-503.mjs', import.meta.url).href,
                join(process.cwd(), 'dist', 'utils', 'batchRunner.js'), '--input', 'input.tsv',
            ], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
            assertEqual(result.status, 1, result.error?.message ?? result.stderr);
            const calls = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('fixture-fetch: '));
            assertEqual(calls.length, 1, 'expected one request to the in-memory fixture');
            assertEqual(calls[0], `fixture-fetch: ${url}`, 'unexpected request');
            const state = loadState(join(dir, 'state.tsv'));
            assertEqual(state?.entries.length, 1, 'a failed entry must survive for retry');
            const [entry] = state.entries;
            assertEqual(entry.url, url, 'entry URL');
            assertEqual(entry.status, 'failed', 'entry status');
            assertEqual(entry.attempts, 1, 'attempt count');
            assertEqual(entry.lastError, 'fetch failed: HTTP 503', 'failure reason');
            assertEqual(readFileSync(join(dir, 'input.tsv'), 'utf8'), input, 'input content');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

tests.push({
    name: 'batch dry-run prints a plan and exits 0 without writing state',
    run: async () => {
        const { spawnSync } = await import('node:child_process');
        const { mkdtempSync, writeFileSync, readdirSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const dir = mkdtempSync(join(tmpdir(), 'crawl-batch-'));
        try {
            writeFileSync(join(dir, 'input.tsv'), 'url\ttitle\tcompany\nhttps://example.com/jobs/1\tEngineer\tAcme\n');
            const result = spawnSync(
                process.execPath,
                [join(process.cwd(), 'dist', 'utils', 'batchRunner.js'), '--input', 'input.tsv', '--dry-run'],
                { cwd: dir, encoding: 'utf8', timeout: 20_000 }
            );
            assertEqual(result.status, 0, `dry run must exit 0: ${result.stderr}`);
            assert(/DRY-RUN/.test(result.stdout), 'dry run prints its plan');
            assertEqual(readdirSync(dir).filter((f) => f !== 'input.tsv').length, 0, 'no state written');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

// ─── 9c. Runtime capability ──────────────────────────────────────────────────

tests.push({
    name: 'the advertised runtime provides a working node:sqlite transaction',
    run: async () => {
        const { DatabaseSync } = await import('node:sqlite');
        const { mkdtempSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const dir = mkdtempSync(join(tmpdir(), 'crawl-sqlite-'));
        const db = new DatabaseSync(join(dir, 'tracker.db'));
        try {
            db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
            db.exec('BEGIN');
            db.prepare('INSERT INTO t (value) VALUES (?)').run('kept');
            db.exec('COMMIT');
            db.exec('BEGIN');
            db.prepare('INSERT INTO t (value) VALUES (?)').run('rolled-back');
            db.exec('ROLLBACK');
            const rows = db.prepare('SELECT value FROM t ORDER BY id').all();
            assertEqual(rows.length, 1, 'rollback discards the uncommitted row');
            assertEqual(rows[0].value, 'kept', 'committed row survives');
        } finally {
            db.close();
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

// ─── 10. Preflight ────────────────────────────────────────────────────────────

tests.push({
    name: 'preflight passes on the repository build and reports every dependency',
    run: async () => {
        const { runPreflight } = await import('../dist/utils/preflight.js');
        const report = await runPreflight();
        assertEqual(report.failures, 0, `preflight failures: ${JSON.stringify(report.checks.filter(c => c.status === 'fail'))}`);
        const depChecks = report.checks.filter((c) => c.name.startsWith('dependency:'));
        assert(depChecks.length >= 10, 'every declared dependency is checked');
        assert(depChecks.some((c) => c.name === 'dependency:js-yaml'), 'js-yaml is a declared dependency');
        assert(depChecks.some((c) => c.name === 'dependency:got-scraping'), 'got-scraping is a declared dependency');
    },
});

tests.push({
    name: 'preflight CLI actually runs when executed directly (guard URL regression)',
    run: async () => {
        const { spawnSync } = await import('node:child_process');
        const result = spawnSync(process.execPath, ['dist/utils/preflight.js', '--json'], {
            encoding: 'utf8',
            timeout: 20_000,
            cwd: process.cwd(),
        });
        assertEqual(result.status, 0, `preflight CLI failed: ${result.stderr}`);
        const report = JSON.parse(result.stdout);
        assertEqual(report.failures, 0, 'no preflight failures');
        assert(report.checks.some((c) => c.name === 'node-runtime'), 'report includes the runtime check');
    },
});

// ─── 11. Provider loader portability ─────────────────────────────────────────

tests.push({
    name: 'provider registry loads all 16 providers through portable module URLs',
    run: async () => {
        const { loadProviders, resetProviderCache } = await import('../dist/providers/index.js');
        resetProviderCache();
        const providers = await loadProviders();
        assertEqual(providers.length, 16, 'all 16 providers load');
        const ids = providers.map((p) => p.id);
        assertEqual(new Set(ids).size, ids.length, 'provider ids are unique');
    },
});

export default tests;
