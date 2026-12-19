import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitScanBatch, recoverPendingScan, writeFileAtomicSync } from '../dist/utils/scanCommit.js';
import { TRACKER_LOCK_BASENAME } from '../dist/utils/trackerWriteLock.js';

const offer = { url: 'https://example.test/jobs/a', title: 'Engineer', company: 'Example' };
const other = { ...offer, url: 'https://example.test/jobs/b' };
const date = '2026-01-02';

async function withTracker(test) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'tracker-write-lock-')));
    const data = join(root, 'data');
    const cache = join(data, 'cache');
    const reports = join(root, 'reports');
    const state = join(root, 'batch-state.tsv');
    const pipeline = join(data, 'pipeline.md');
    const paths = { pipeline, history: join(data, 'scan-history.tsv'), seen: join(cache, 'seen-urls.json'),
        pending: join(cache, 'ats-scan.pending.json') };
    const env = { ...process.env, CRAWL_JOB_TRACKER_DIR: root, CRAWL_JOB_STATE_FILE: state,
        CRAWL_JOB_REPORTS_DIR: reports, CRAWL_JOB_PIPELINE_FILE: pipeline,
        DOTENV_CONFIG_PATH: devNull, PROBE_SCAN_PATHS: JSON.stringify(paths), PROBE_OFFER: JSON.stringify(other) };
    const cli = (script, ...args) => {
        const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: 10_000 });
        assert.ifError(child.error);
        return child;
    };
    const exec = (script) => cli('--input-type=module', '-e', script);
    try {
        await test({ root, data, cache, reports, state, paths, env, cli, exec });
    } finally {
        fs.rmSync(root, { force: true, recursive: true });
    }
}

function seed({ reports, state, paths }, item = offer) {
    fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(join(reports, '007-role.md'), '**PDF:** available\n');
    fs.writeFileSync(state, 'row\t' + item.url + '\tcompleted\t\t\t007\t4\t\t0\n');
    writeFileAtomicSync(paths.pipeline, '# Pipeline\n\n## Pendientes\n- [ ] ' + item.url +
        ' | Example | Engineer\n\n## Procesadas\n');
}

async function whileHolding(env, childScript, test) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timeout = AbortSignal.timeout(6_000);
    try {
        const [marker] = await Promise.race([
            once(child.stdout, 'data'),
            exited.then(() => { throw Error('Tracker lock holder exited before readiness: ' + stderr); }),
            once(timeout, 'abort').then(() => { throw Error('Tracker lock holder timed out: ' + stderr); }),
        ]);
        assert.equal(marker.toString('utf8').trim(), 'READY');
        await test(async () => {
            assert.equal(child.kill('SIGKILL'), true);
            assert.deepEqual(await exited, [null, 'SIGKILL']);
        });
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await exited;
        }
    }
}

const ready = [
    "const pause = () => { fs.writeSync(1, 'READY\\n');",
    "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000); };",
].join('\n');
const loadPaths = "const paths = JSON.parse(process.env.PROBE_SCAN_PATHS);";
const checker = 'dist/utils/pipeline.js';
const maintain = 'dist/maintenance.js';

export default [
    {
        name: 'tracker and maintenance mutations contend on the physical parent while previews remain read-only',
        run: () => withTracker(async ctx => {
            const { root, data, paths, cli, env, exec } = ctx;
            seed(ctx);
            fs.mkdirSync(ctx.cache);
            fs.writeFileSync(paths.pending, JSON.stringify({ version: 1, date, offers: [other] }));
            const before = fs.readFileSync(paths.pipeline);
            const journal = fs.readFileSync(paths.pending);
            const fixedBackup = paths.pipeline + '.pre-reconcile.bak';
            fs.writeFileSync(fixedBackup, 'never replace this backup');
            let target = paths.pipeline;
            if (process.platform !== 'win32') {
                const alias = join(root, 'alias');
                fs.symlinkSync(data, alias, 'dir');
                target = join(alias, 'pipeline.md');
            }
            const writer = [
                "import * as fs from 'node:fs';",
                "import { withTrackerWriteLock } from './dist/utils/trackerWriteLock.js';",
                ready, "withTrackerWriteLock(process.env.PROBE_ALIAS, pause);",
            ].join('\n');
            await whileHolding({ ...env, PROBE_ALIAS: target }, writer, async kill => {
                for (const command of [
                    [checker, 'tracker', 'reconcile', '--pipeline', target],
                    [maintain, 'reconcile', '--fix'],
                    [checker, 'tracker', 'scan-ats', '--recover-only'],
                ]) {
                    const blocked = cli(...command);
                    assert.notEqual(blocked.status, 0);
                    assert.match(blocked.stdout + blocked.stderr, /Another tracker writer is active/);
                }
                const commit = exec([
                    "import { commitScanBatch } from './dist/utils/scanCommit.js';", loadPaths,
                    "await commitScanBatch(paths, [JSON.parse(process.env.PROBE_OFFER)], '2026-01-02');",
                ].join('\n'));
                assert.notEqual(commit.status, 0);
                assert.match(commit.stderr, /Another tracker writer is active/);
                assert.equal(cli(checker, 'tracker', 'reconcile', '--dry-run').status, 0);
                assert.equal(cli(maintain, 'reconcile', '--fix', '--dry-run').status, 0);
                assert.deepEqual(fs.readFileSync(paths.pipeline), before);
                assert.deepEqual(fs.readFileSync(paths.pending), journal);
                assert.equal(fs.readFileSync(fixedBackup, 'utf8'), 'never replace this backup');
                assert.equal(fs.existsSync(paths.history), false);
                assert.equal(fs.existsSync(paths.seen), false);
                await kill();
            });
            const fixed = cli(checker, 'tracker', 'reconcile', '--pipeline', target);
            assert.equal(fixed.status, 0, fixed.stderr);
            assert.match(fs.readFileSync(paths.pipeline, 'utf8'), /\[x\] \[7\]/);
            assert.equal(fs.readFileSync(fixedBackup, 'utf8'), 'never replace this backup');
            const generated = fs.readdirSync(data).filter(name => /^pipeline\.md\.pre-reconcile\..+\.bak$/.test(name));
            assert.equal(generated.length, 1);
            assert.deepEqual(fs.readFileSync(join(data, generated[0])), before);

            seed(ctx, other);
            const beforeMaintenance = fs.readFileSync(paths.pipeline);
            const maintained = cli(maintain, 'reconcile', '--fix');
            assert.equal(maintained.status, 0, maintained.stderr);
            assert.match(fs.readFileSync(paths.pipeline, 'utf8'), /\[x\] \[7\]/);
            const after = fs.readdirSync(data).filter(name => /^pipeline\.md\.pre-reconcile\..+\.bak$/.test(name));
            assert.equal(after.length, 2);
            assert.ok(after.some(name => fs.readFileSync(join(data, name)).equals(beforeMaintenance)));
        }),
    },
    {
        name: 'a killed scan releases the mutex and restores its saved date and local staged journal',
        run: () => withTracker(async ({ data, paths, cli, env }) => {
            const writer = [
                "import * as fs from 'node:fs';",
                "import { commitScanBatch, writeFileAtomicSync } from './dist/utils/scanCommit.js';",
                loadPaths, ready,
                "commitScanBatch(paths, [JSON.parse(process.env.PROBE_OFFER)], '2026-01-02', {",
                "    write(file, content, options) {",
                "        writeFileAtomicSync(file, content, options);",
                "        if(file === paths.pending && process.platform !== 'win32') fs.linkSync(file, file + '.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp');",
                "        if(file === paths.pipeline) pause();",
                "    }, remove: fs.unlinkSync",
                "});",
            ].join('\n');
            await whileHolding(env, writer, async kill => {
                assert.equal(fs.existsSync(paths.pending), true);
                assert.equal(fs.existsSync(paths.history), false);
                assert.equal(fs.existsSync(paths.seen), false);
                const saved = fs.readFileSync(paths.pipeline);
                const refused = cli(checker, 'tracker', 'scan-ats', '--recover-only');
                assert.notEqual(refused.status, 0);
                assert.match(refused.stderr, /Another tracker writer is active/);
                await kill();
                const recovered = cli(checker, 'tracker', 'scan-ats', '--recover-only');
                assert.equal(recovered.status, 0, recovered.stderr);
                assert.deepEqual(fs.readFileSync(paths.pipeline), saved);
                assert.match(fs.readFileSync(paths.history, 'utf8'), /^2026-01-02\t/m);
                assert.deepEqual(JSON.parse(fs.readFileSync(paths.seen, 'utf8')), [other.url]);
                assert.equal(fs.existsSync(paths.pending), false);
                assert.equal(fs.statSync(join(data, TRACKER_LOCK_BASENAME)).size, 0);
                assert.equal(recoverPendingScan(paths), 0);
            });
        }),
    },
    {
        name: 'fresh previews and no-op recovery never create a tracker mutex',
        run: () => withTracker(({ data, cli, exec }) => {
            const preview = exec("const { reverseAtsScan } = await import('./dist/utils/reverseAtsScanner.js'); await reverseAtsScan({ dryRun: true, ats: [] });");
            assert.equal(preview.status, 0, preview.stderr);
            assert.equal(cli(checker, 'tracker', 'reconcile', '--dry-run').status, 0);
            assert.equal(cli(maintain, 'reconcile', '--fix', '--dry-run').status, 0);
            assert.equal(cli(checker, 'tracker', 'scan-ats', '--recover-only').status, 0);
            assert.equal(fs.existsSync(data), false);
        }),
    },
    {
        name: 'scan writes and journal deletion use the locked physical paths through a directory alias',
        run: () => withTracker(({ root, data, paths }) => {
            fs.mkdirSync(data);
            const alias = join(root, 'tracker-alias');
            fs.symlinkSync(data, alias, process.platform === 'win32' ? 'junction' : 'dir');
            const aliased = { pipeline: join(alias, 'pipeline.md'), history: join(alias, 'scan-history.tsv'),
                seen: join(alias, 'cache', 'seen-urls.json'), pending: join(alias, 'cache', 'ats-scan.pending.json') };
            const unrelated = join(root, 'unrelated');
            fs.mkdirSync(unrelated);
            const sentinel = join(unrelated, 'save-this.txt');
            fs.writeFileSync(sentinel, 'leave these bytes alone\n');
            const events = [];
            const callback = failAtHistory => ({
                write(file, content, options) {
                    events.push(['write', file]);
                    if (failAtHistory && file.endsWith('scan-history.tsv')) throw new Error('test interruption');
                    writeFileAtomicSync(file, content, options);
                },
                remove(file) {
                    events.push(['remove', file]);
                    fs.unlinkSync(file);
                },
            });

            assert.throws(() => commitScanBatch(aliased, [offer], date, callback(true)), /test interruption/);
            assert.deepEqual(events, [['write', paths.pending], ['write', paths.pipeline], ['write', paths.history]]);
            assert.equal(fs.realpathSync.native(alias), data);
            assert.equal(fs.existsSync(paths.pending), true);
            const pipeline = fs.readFileSync(paths.pipeline);
            events.length = 0;
            assert.equal(recoverPendingScan(aliased, callback(false)), 1);
            assert.deepEqual(events, [['write', paths.history], ['write', paths.seen], ['remove', paths.pending]]);
            assert.deepEqual(fs.readFileSync(paths.pipeline), pipeline);
            assert.equal(fs.existsSync(paths.pending), false);
            assert.deepEqual(fs.readdirSync(unrelated), ['save-this.txt']);
            assert.equal(fs.readFileSync(sentinel, 'utf8'), 'leave these bytes alone\n');
        }),
    },
    {
        name: 'scan refuses aliased sidecars or a history target that would overwrite its mutex',
        run: () => withTracker(({ root, data, cache, paths }) => {
            fs.mkdirSync(data);
            assert.throws(() => commitScanBatch({ ...paths, history: join(data, TRACKER_LOCK_BASENAME) }, [offer], date),
                /history file must not be the tracker writer lock/);
            assert.equal(fs.statSync(join(data, TRACKER_LOCK_BASENAME)).size, 0);
            assert.equal(fs.existsSync(paths.pipeline), false);
            if (process.platform === 'win32') return;
            const alternate = join(root, 'other-cache');
            fs.mkdirSync(alternate);
            fs.symlinkSync(alternate, cache, 'dir');
            assert.throws(() => commitScanBatch(paths, [offer], date), /cache must be a local directory/);
            assert.deepEqual(fs.readdirSync(alternate), []);
            fs.unlinkSync(cache);
            fs.mkdirSync(cache);
            const external = join(root, 'external-pending.json');
            fs.writeFileSync(external, JSON.stringify({ version: 1, date, offers: [offer] }));
            fs.linkSync(external, paths.pending);
            assert.throws(() => recoverPendingScan(paths), /aliased outside its staging files/);
            assert.equal(fs.existsSync(paths.pipeline), false);
            assert.ok(fs.existsSync(paths.pending));
        }),
    },
];
