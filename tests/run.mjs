import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RUN_LIVE = process.env.RUN_LIVE_TESTS === '1' || process.argv.includes('--live');

// Fixtures may overwrite the whole dedup store. Never run them on a caller's
// storage or tracker paths. Set these before the harness captures any paths.
const scratch = mkdtempSync(join(tmpdir(), 'crawl-job-tests-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
process.env.CRAWLEE_STORAGE_DIR = join(scratch, 'storage');
mkdirSync(process.env.CRAWLEE_STORAGE_DIR);
process.env.CRAWL_JOB_TRACKER_DIR = scratch;

// Seed only the checked-in asset needed by the cover-letter fixture. Minimal
// runner fixtures need not ship it, and no template comes from the caller.
const coverLetterTemplate = new URL('../templates/cover-letter-template.html', import.meta.url);
if (existsSync(coverLetterTemplate)) {
    const templates = join(scratch, 'templates');
    mkdirSync(templates);
    copyFileSync(coverLetterTemplate, join(templates, 'cover-letter-template.html'));
}
for (const key of [
    'CRAWL_JOB_BATCH_DIR', 'CRAWL_JOB_STATE_FILE', 'CRAWL_JOB_REPORTS_DIR', 'CRAWL_JOB_PIPELINE_FILE',
    'CRAWL_JOB_LOG_FILE', 'CRAWL_JOB_JSON_LOG_FILE', 'PERSIST_DEAD_LETTER',
    'ALERT_JOURNAL_PATH', 'COST_LEDGER_PATH', 'PAID_ADMISSION_STATE_DIR',
    'CRAWL_JOB_SUBSCRIPTION_PATH', 'CRAWL_JOB_DEVICE_OAUTH_PATH',
]) delete process.env[key];
process.env.DOTENV_CONFIG_PATH = RUN_LIVE ? (process.env.DOTENV_CONFIG_PATH ?? devNull) : devNull;

const { SkipError } = await import('./harness.mjs');

export { SkipError };

const distGuard = join(process.cwd(), 'dist', 'main.js');
if (!existsSync(distGuard)) {
    console.error('⚠ dist/ not found. Run: npm run build first, or use npm test');
    process.exit(1);
}

const __filename = fileURLToPath(import.meta.url);
const specsDir = dirname(__filename);
// Live tests make real network calls. They are opt-in so the default suite stays
// deterministic and offline-safe, and CI can run them separately.
const specFiles = readdirSync(specsDir)
    .filter((file) => file.endsWith('.spec.js'))
    .filter((file) => RUN_LIVE || !file.endsWith('.live.spec.js'))
    .sort();
const verbose = process.argv.includes('--verbose');
if (verbose) {
    console.log(`[runner] scanning: ${specsDir}`);
}

// A suite that never returns is a broken suite, not a slow one. Every test gets
// an individual deadline so CI cannot hang on an unresolved promise.
const DEFAULT_TEST_TIMEOUT_MS = 30_000;
const configuredTimeout = Number(process.env.TEST_TIMEOUT_MS);
const TEST_TIMEOUT_MS = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_TEST_TIMEOUT_MS;

class TestTimeoutError extends Error {
    constructor(ms) {
        super(`timed out after ${ms}ms`);
        this.name = 'TestTimeoutError';
    }
}

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TestTimeoutError(ms)), ms);
        // Do not keep the event loop alive just for the watchdog.
        if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

if (specFiles.length === 0) {
    console.error(`✗ No *.spec.js files found in ${specsDir} — refusing to report an empty suite as success.`);
    process.exit(1);
}

let passed = 0;
let failed = 0;
let skipped = 0;
let totalDuration = 0;
let suitesWithTests = 0;

for (const file of specFiles) {
    const suite = file.replace(/\.spec\.js$/, '');
    const specPath = join(specsDir, file);

    let module;
    try {
        module = await import(pathToFileURL(specPath).href);
    } catch (err) {
        failed += 1;
        console.log(`✗ [${suite}] failed to import — ${err?.message ?? String(err)}`);
        if (verbose && err?.stack) console.log(err.stack);
        continue;
    }

    const testCases = Array.isArray(module?.default) ? module.default : [];
    if (testCases.length === 0) {
        // A spec file that contributes no assertions is a defect, not a pass.
        failed += 1;
        console.log(`✗ [${suite}] exported no tests — a spec file must contribute at least one assertion`);
        continue;
    }

    suitesWithTests += 1;

    for (const testCase of testCases) {
        if (typeof testCase?.run !== 'function') {
            failed += 1;
            console.log(`✗ [${suite}] ${testCase?.name ?? 'unnamed test'} — test object has no run() function`);
            continue;
        }

        const name = testCase.name ?? 'unnamed test';
        const label = `[${suite}] ${name}`;
        const start = performance.now();
        try {
            await withTimeout(Promise.resolve().then(() => testCase.run()), testCase.timeoutMs ?? TEST_TIMEOUT_MS);
            const durationMs = Math.max(0, Math.round(performance.now() - start));
            totalDuration += durationMs;
            passed += 1;
            console.log(`✓ ${label} (${durationMs}ms)`);
        } catch (err) {
            const durationMs = Math.max(0, Math.round(performance.now() - start));
            totalDuration += durationMs;
            if (err instanceof SkipError) {
                skipped += 1;
                const reason = err.message ? `: ${err.message}` : '';
                console.log(`↷ ${label} — skipped${reason} (${durationMs}ms)`);
                continue;
            }

            failed += 1;
            const message = err?.message ?? String(err);
            console.log(`✗ ${label} — ${message}`);
            if (verbose && err?.stack) {
                console.log(err.stack);
            }
        }
    }
}

console.log('');
console.log(
    `Results: ${passed} passed | ${failed} failed | ${skipped} skipped ` +
    `across ${suitesWithTests} suite(s) — ${totalDuration}ms total`
);

if (passed + failed + skipped === 0) {
    console.error('✗ No tests were executed — treating an empty run as failure.');
    process.exit(1);
}

process.exit(failed > 0 ? 1 : 0);
