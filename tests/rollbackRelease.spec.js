import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function scenario(name, check) {
    return { name, run() {
        const root = mkdtempSync(join(tmpdir(), 'crawl-rollback-'));
        try {
            const repo = join(root, 'repo');
            const bin = join(root, 'bin');
            const marker = join(repo, 'storage/deploy/last-known-good.json');
            const log = join(root, 'calls');
            mkdirSync(bin);
            mkdirSync(join(repo, 'deploy'), { recursive: true });
            mkdirSync(join(repo, 'storage/deploy'), { recursive: true });
            for (const file of ['rollback.sh', 'release-marker.mjs']) {
                const src = new URL('../deploy/' + file, import.meta.url);
                if (existsSync(src)) copyFileSync(src, join(repo, 'deploy', file));
            }
            const shellEnv = {
                PATH: bin + ':' + process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1',
                TEST_CALLS: log, TEST_FAIL_HEALTH: '0',
            };
            // Even the success path calls only local Git and mocked build/service
            // commands. The mocked node forwards just the manifest helper.
            for (const tool of ['npm', 'sudo', 'sleep']) {
                writeFileSync(join(bin, tool), '#!/bin/sh\nprintf "%s\\n" "$0 $*" >> "$TEST_CALLS"\n', { mode: 0o755 });
            }
            writeFileSync(join(bin, 'node'), [
                '#!/bin/sh',
                'case "$1" in',
                '  dist/utils/preflight.js) printf "preflight\\n" >> "$TEST_CALLS"; exit 0 ;;',
                '  dist/healthcheck.js) printf "health\\n" >> "$TEST_CALLS"; exit "$TEST_FAIL_HEALTH" ;;',
                '  --input-type=module) if [ "${TEST_RECORD_HELPER:-0}" = "1" ]; then printf "helper invoked\\n" >> "$TEST_CALLS"; exit 9; fi ;;',
                'esac',
                'exec ' + JSON.stringify(process.execPath) + ' "$@"',
                '',
            ].join('\n'), { mode: 0o755 });
            const git = (...args) => execFileSync('git', args, { cwd: repo, env: shellEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
            git('init', '-q', '-b', 'main');
            git('config', 'user.name', 'Rollback fixture');
            git('config', 'user.email', 'fixture@example.invalid');
            const tracked = join(repo, 'version.txt');
            const local = join(repo, 'local.txt');
            const ignored = join(repo, 'ignored.local');
            const commit = version => {
                writeFileSync(tracked, version);
                git('add', '-u');
                git('add', 'version.txt');
                git('commit', '-qm', version);
                return git('rev-parse', 'HEAD');
            };
            writeFileSync(local, 'tracked by A');
            writeFileSync(ignored, 'tracked by A');
            git('add', 'local.txt', 'ignored.local');
            const a = commit('A');
            rmSync(local);
            rmSync(ignored);
            writeFileSync(join(repo, '.gitignore'), 'ignored.local\n');
            const helper = join(repo, 'deploy/release-marker.mjs');
            git('add', '.gitignore');
            if (existsSync(helper)) git('add', 'deploy/release-marker.mjs');
            const b = commit('B');
            const run = (args, extraEnv = {}) => spawnSync('bash', ['deploy/rollback.sh', ...args], {
                cwd: repo, env: { ...shellEnv, ...extraEnv }, encoding: 'utf8', timeout: 10_000,
            });
            const setMarker = (commit, previousCommit = '') => writeFileSync(marker, JSON.stringify({ commit, previousCommit }));
            const getMarker = () => JSON.parse(readFileSync(marker, 'utf8'));
            const calls = () => existsSync(log) ? readFileSync(log, 'utf8') : '';
            check({ a, b, commit, git, tracked, local, ignored, marker, setMarker, getMarker, run, calls, helper });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    } };
}

function expectStatus(result, status) {
    assert.equal(result.status, status, result.error?.message || result.stdout + result.stderr);
}

export default [
    scenario('rollback plans the previous verified commit when HEAD is already last-known-good', ({ a, b, setMarker, run, git, calls }) => {
        setMarker(b, a);
        const result = run(['--dry-run']);
        expectStatus(result, 0);
        assert.ok(result.stdout.includes('Dry run: would check out ' + a), result.stdout);
        assert.equal(git('rev-parse', 'HEAD'), b);
        assert.equal(calls(), '');
    }),
    scenario('rollback rejects missing, corrupt, unknown, and non-distinct default releases', ({ a, b, marker, setMarker, run, calls }) => {
        expectStatus(run(['--dry-run']), 2);
        writeFileSync(marker, '{');
        const corrupt = run(['--dry-run']);
        expectStatus(corrupt, 2);
        assert.match(corrupt.stderr, /invalid rollback marker/i);
        setMarker('0'.repeat(40), a);
        expectStatus(run(['--dry-run']), 2);
        setMarker(b, b);
        const none = run(['--dry-run']);
        expectStatus(none, 2);
        assert.match(none.stderr, /no previous verified release/i);
        assert.equal(calls(), '');
    }),
    scenario('explicit ref resolves once and no-op at current HEAD needs no marker or service restart', ({ a, b, run, git, calls }) => {
        git('tag', 'older', a);
        const older = run(['--dry-run', 'older']);
        expectStatus(older, 0);
        assert.ok(older.stdout.includes('Dry run: would check out ' + a), older.stdout);
        const same = run([b.slice(0, 9)]);
        expectStatus(same, 0);
        assert.match(same.stdout, /already on/i);
        assert.equal(calls(), '');
    }),
    scenario('successful rollback of the current verified release cannot roll forward again by default', ({ a, b, setMarker, getMarker, run, git, calls, helper }) => {
        setMarker(b, a);
        expectStatus(run([]), 0);
        assert.equal(git('rev-parse', 'HEAD'), a);
        assert.equal(getMarker().commit, a);
        assert.equal(getMarker().previousCommit, '');
        assert.match(calls(), /systemctl restart crawl-job/);
        assert.match(calls(), /health/);
        assert.equal(existsSync(helper), false, 'the target predates the helper');
        // Exercise the new planner against the same marker even though the old
        // release itself did not ship the new planner yet.
        copyFileSync(new URL('../deploy/release-marker.mjs', import.meta.url), helper);
        expectStatus(run(['--dry-run']), 2);
    }),
    scenario('unverified HEAD rolls back to the last good release without dropping its verified predecessor', ({ a, b, commit, setMarker, getMarker, run, git }) => {
        commit('C');
        setMarker(b, a);
        expectStatus(run([]), 0);
        assert.equal(git('rev-parse', 'HEAD'), b);
        assert.equal(getMarker().previousCommit, a);
        assert.equal(getMarker().commit, b);
    }),
    scenario('failed health does not stamp an explicitly selected release as good', ({ a, b, setMarker, getMarker, run, git }) => {
        setMarker(b, a);
        expectStatus(run([a], { TEST_FAIL_HEALTH: '1' }), 1);
        assert.equal(git('rev-parse', 'HEAD'), a);
        assert.deepEqual(getMarker(), { commit: b, previousCommit: a });
    }),
    scenario('rollback refuses unstaged or staged tracked edits before checkout or service changes', ({ a, b, tracked, run, git, calls }) => {
        writeFileSync(tracked, 'local edit');
        expectStatus(run([a]), 1);
        git('add', 'version.txt');
        expectStatus(run([a]), 1);
        assert.equal(git('rev-parse', 'HEAD'), b);
        assert.equal(readFileSync(tracked, 'utf8'), 'local edit');
        assert.equal(calls(), '');
    }),
    scenario('rollback rejects a locally edited helper before invoking it', ({ a, b, helper, run, git, calls }) => {
        // This mock records attempted invocation without running the edited helper.
        writeFileSync(helper, 'not runnable JavaScript');
        for (const stage of [false, true]) {
            if (stage) git('add', 'deploy/release-marker.mjs');
            const result = run([a], { TEST_RECORD_HELPER: '1' });
            expectStatus(result, 1);
            assert.match(result.stdout, /staged or unstaged changes/i);
            assert.equal(git('rev-parse', 'HEAD'), b);
            assert.equal(readFileSync(helper, 'utf8'), 'not runnable JavaScript');
            assert.equal(calls(), '');
        }
    }),
    scenario('rollback preserves colliding untracked and ignored local files', ({ a, b, local, ignored, run, git, calls }) => {
        for (const file of [local, ignored]) {
            writeFileSync(file, 'keep local');
            expectStatus(run([a]), 1);
            assert.equal(git('rev-parse', 'HEAD'), b);
            assert.equal(readFileSync(file, 'utf8'), 'keep local');
            rmSync(file);
        }
        assert.equal(calls(), '');
    }),
    scenario('deploying the same SHA twice retains the distinct previous verified release', ({ a, b, setMarker, getMarker, marker }) => {
        setMarker(a);
        const script = new URL('../deploy/release-marker.mjs', import.meta.url);
        for (let repeat = 0; repeat < 2; repeat++) {
            const result = spawnSync(process.execPath, [fileURLToPath(script), 'deploy', marker, b, 'v22.23.1', 'fixture'], { encoding: 'utf8', timeout: 10_000 });
            expectStatus(result, 0);
            assert.equal(getMarker().commit, b);
            assert.equal(getMarker().previousCommit, a);
        }
    }),
];
