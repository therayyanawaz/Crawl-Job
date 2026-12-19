import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';

const offer = { url: 'https://example.test/jobs/recover', title: 'Engineer', company: 'Example' };
const date = '2026-01-02';
const guard = 'data:text/javascript,' + encodeURIComponent([
    "import { registerHooks } from 'node:module';",
    "function unexpected() { console.error('Unexpected provider, fetch or application tracker in recovery-only fixture'); process.exit(91); }",
    "registerHooks({ load(url, context, nextLoad) {",
    "    if (/\\/dist\\/providers\\/(?!_|index\\.js|resolve\\.js)[^/]+\\.js$/.test(url)) unexpected();",
    "    if (/\\/trackerMerge\\.js$/.test(url)) unexpected();",
    "    return nextLoad(url, context);",
    "} });",
    "globalThis.fetch = unexpected;",
].join('\n'));

function withTracker(run, raw) {
    const root = mkdtempSync(join(tmpdir(), 'crawl-recover-only-'));
    const data = join(root, 'data');
    const cache = join(data, 'cache');
    const pending = join(cache, 'ats-scan.pending.json');
    const files = {
        data, pending, pipeline: join(data, 'pipeline.md'), history: join(data, 'scan-history.tsv'),
        additions: join(root, 'batch', 'tracker-additions'),
        seen: join(cache, 'seen-urls.json'), companyCache: join(cache, 'ats-companies'),
    };
    const cli = (...args) => {
        const child = spawnSync(process.execPath, [
            '--import', guard, 'dist/utils/pipeline.js', 'tracker', 'scan-ats', ...args,
        ], {
            encoding: 'utf8', timeout: 10_000,
            env: { ...process.env, CRAWL_JOB_TRACKER_DIR: root, DOTENV_CONFIG_PATH: devNull },
        });
        assert.ifError(child.error);
        assert.doesNotMatch(child.stderr, /Unexpected provider, fetch or application tracker/);
        assert.equal(existsSync(files.additions), false, 'recovery must not initialize application tracking');
        return child;
    };
    try {
        if (raw !== undefined) {
            mkdirSync(cache, { recursive: true });
            writeFileSync(pending, raw);
        }
        return run(cli, files);
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
}

const recorded = JSON.stringify({ version: 1, date, offers: [offer] });

export default [
    {
        name: 'recover-only is an offline no-op on a fresh tracker',
        run: () => withTracker((cli, files) => {
            const result = cli('--recover-only');
            assert.equal(result.status, 0, result.stderr);
            assert.match(result.stdout, /No pending ATS scan to recover/);
            assert.equal(existsSync(files.data), false);
        }),
    },
    {
        name: 'recover-only replays saved postings and original date without starting discovery',
        run: () => withTracker((cli, files) => {
            const result = cli('--recover-only');
            assert.equal(result.status, 0, result.stderr);
            assert.match(result.stdout, /Recovered 1 posting/);
            assert.doesNotMatch(result.stdout, /Companies scanned|Candidate policy/);
            assert.equal(existsSync(files.pending), false);
            assert.equal(existsSync(files.companyCache), false);
            assert.ok(readFileSync(files.pipeline, 'utf8').includes(offer.url));
            const rows = readFileSync(files.history, 'utf8').split('\n');
            assert.deepEqual(rows[1].split('\t'), [date, '', offer.company, offer.title, offer.url, '']);
            assert.equal(rows.length, 3, 'exactly one historical record plus its header');
            assert.deepEqual(JSON.parse(readFileSync(files.seen, 'utf8')), [offer.url]);
            const again = cli('--recover-only');
            assert.equal(again.status, 0, again.stderr);
            assert.match(again.stdout, /No pending ATS scan to recover/);
            assert.equal(readFileSync(files.history, 'utf8'), rows.join('\n'));
        }, recorded),
    },
    {
        name: 'recover-only rejects values, dry-run and discovery options before touching state',
        run: () => withTracker((cli, files) => {
            for (const args of [
                ['--recover-only', '--dry-run'], ['--recover-only', '--ats', 'lever'],
                ['--since', '1', '--recover-only'], ['--recover-only=1'], ['--recover-only', 'yes'],
            ]) {
                const result = cli(...args);
                assert.notEqual(result.status, 0);
                assert.match(result.stderr, /--recover-only must be used by itself/);
                assert.equal(readFileSync(files.pending, 'utf8'), recorded);
                assert.equal(existsSync(files.pipeline), false);
                assert.equal(existsSync(files.history), false);
                assert.equal(existsSync(files.seen), false);
                assert.equal(existsSync(files.companyCache), false);
            }
        }, recorded),
    },
    {
        name: 'recover-only reports a damaged journal without starting discovery or rewriting bytes',
        run: () => withTracker((cli, files) => {
            const result = cli('--recover-only');
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /Invalid or unsupported pending ATS scan/);
            assert.equal(readFileSync(files.pending, 'utf8'), '{"partial":');
            assert.equal(existsSync(files.pipeline), false);
            assert.equal(existsSync(files.history), false);
            assert.equal(existsSync(files.seen), false);
            assert.equal(existsSync(files.companyCache), false);
        }, '{"partial":'),
    },
];
