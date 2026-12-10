/** W47 — the handoff package is bounded, refuses credentials and is verifiable. */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildPackage, checkPackage, isAllowed, renderBrief, scanForSecrets } from '../scripts/handoff.mjs';

const tests = [];

function fixture() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
    mkdirSync(path.join(dir, 'src'));
    mkdirSync(path.join(dir, 'tests'));
    mkdirSync(path.join(dir, 'docs'));
    writeFileSync(path.join(dir, 'src', 'thing.ts'), 'export const value = 1;\n');
    writeFileSync(path.join(dir, 'tests', 'thing.spec.js'), 'export default [];\n');
    writeFileSync(path.join(dir, '.env'), 'SERPER_API_KEY=not-a-real-key\n');
    mkdirSync(path.join(dir, 'reports'));
    writeFileSync(path.join(dir, 'reports', 'report.md'), '# private\n');
    writeFileSync(path.join(dir, 'docs', 'IMPROVEMENT_STATUS.json'), JSON.stringify({
        work_packages: [
            { task_id: 'W01', status: 'verified', commit: 'abc1234', tests: ['a'], changes: ['b'], evidence_paths: [] },
            { task_id: 'W02', status: 'pending' },
        ],
    }));
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'handoff@example.invalid');
    git('config', 'user.name', 'Handoff Fixture');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return dir;
}

const outDir = (dir) => {
    const target = path.join(dir, 'package');
    mkdirSync(target, { recursive: true });
    return target;
};

tests.push({
    name: 'the allow-list is an allow-list',
    run: async () => {
        for (const allowed of ['src/orchestrator.ts', 'tests/run.mjs', 'scripts/handoff.mjs', 'docs/OPERATIONS.md', 'README.md', 'deploy/crawl-job.service', 'migrations/001_init.sql']) {
            if (!isAllowed(allowed)) throw new Error(allowed + ' should be reviewable');
        }
        for (const denied of ['.env', '.env.local', 'storage/handoff/x/MANIFEST.json', 'reports/r.md', 'logs/a.log', 'data/dump.sql', 'dist/main.js', 'node_modules/pg/index.js', '../outside.txt', 'C:/Windows/system32.txt']) {
            if (isAllowed(denied)) throw new Error(denied + ' must never leave the machine');
        }
    },
});

tests.push({
    name: 'a package contains only listed files, with matching hashes',
    run: async () => {
        const dir = fixture();
        const out = outDir(dir);
        const result = buildPackage({
            projectRoot: dir,
            outDir: out,
            files: ['src/thing.ts', '.env', 'reports/report.md', 'src/missing.ts'],
        });
        if (!result.ok) throw new Error('the package was refused');
        if (result.manifest.files.length !== 1) throw new Error('included ' + result.manifest.files.length + ' files');
        if (existsSync(path.join(out, 'files', '.env'))) throw new Error('.env was packaged');
        if (existsSync(path.join(out, 'files', 'reports', 'report.md'))) throw new Error('a private report was packaged');
        const skipped = result.manifest.skipped.map((s) => s.path).sort();
        if (skipped.join(',') !== '.env,reports/report.md,src/missing.ts') throw new Error('skipped: ' + skipped.join(','));

        const check = checkPackage(out);
        if (!check.ok) throw new Error('a fresh package failed its own check: ' + check.problems.join('; '));

        // Tampering with a handed-over file must be visible.
        writeFileSync(path.join(out, 'files', 'src', 'thing.ts'), 'export const value = 2;\n');
        if (checkPackage(out).ok) throw new Error('an edited file still verified');

        // So must a file that was slipped in.
        buildPackage({ projectRoot: dir, outDir: out, files: ['src/thing.ts'] });
        writeFileSync(path.join(out, 'files', 'src', 'extra.ts'), '// not handed over\n');
        const extra = checkPackage(out);
        if (extra.ok) throw new Error('an unlisted file was accepted');
        if (!extra.problems.some((p) => /extra\.ts is present but not listed/.test(p))) throw new Error('the unlisted file was not named');
    },
});

tests.push({
    name: 'a credential stops the package instead of shipping',
    run: async () => {
        const dir = fixture();
        const out = outDir(dir);
        writeFileSync(path.join(dir, 'src', 'leak.ts'), 'const key = "sk-' + 'a'.repeat(32) + '";\n');
        const result = buildPackage({ projectRoot: dir, outDir: out, files: ['src/thing.ts', 'src/leak.ts'] });
        if (result.ok) throw new Error('a package with a credential was produced');
        if (!result.refused.some((r) => r.path === 'src/leak.ts')) throw new Error('the leaking file was not named');
        if (existsSync(path.join(out, 'MANIFEST.json'))) throw new Error('a manifest was written anyway');
        if (existsSync(path.join(out, 'files', 'src', 'leak.ts'))) throw new Error('the credential was copied into the package');

        // And the detector itself is not vacuous.
        if (scanForSecrets('nothing to see').length !== 0) throw new Error('a clean file was flagged');
        if (scanForSecrets('AKIA' + 'A'.repeat(16)).length === 0) throw new Error('an AWS key was missed');
        if (scanForSecrets('postgres://user:' + 'hunter2secret' + '@db:5432/x').length === 0) {
            throw new Error('a URL credential was missed');
        }
        // A nested env file is never reviewable, even when its content looks harmless.
        if (isAllowed('src/.env.local')) throw new Error('a nested env file was reviewable');
    },
});

tests.push({
    name: 'a hostile manifest cannot make the check read outside the package',
    run: async () => {
        const dir = fixture();
        const out = outDir(dir);
        buildPackage({ projectRoot: dir, outDir: out, files: ['src/thing.ts'] });

        // A secret lives beside the package; a traversal entry must not reach it.
        writeFileSync(path.join(dir, 'outside.txt'), 'SECRET_OUTSIDE\n');
        const manifestPath = path.join(out, 'MANIFEST.json');
        const real = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const good = real.files[0];
        const hostile = [
            '../outside.txt',
            '../../outside.txt',
            '..\\outside.txt',
            path.join(dir, 'outside.txt'),
            'C:/Windows/win.ini',
            '/etc/hostname',
        ];
        for (const entry of hostile) {
            writeFileSync(manifestPath, JSON.stringify({
                ...real,
                files: [...real.files, { ...good, path: entry }],
            }));
            const result = checkPackage(out);
            if (result.ok) throw new Error('a package with path ' + entry + ' verified');
            if (!result.problems.some((p) => /outside the package/.test(p))) {
                throw new Error('path ' + entry + ' was not named as outside the package: ' + result.problems.join('; '));
            }
        }

        // A symlink inside files/ is not a listed regular file.
        writeFileSync(path.join(out, 'files', 'src', 'link.ts'), 'x');
        rmSync(path.join(out, 'files', 'src', 'link.ts'));
        try {
            symlinkSync(path.join(dir, 'outside.txt'), path.join(out, 'files', 'src', 'link.ts'));
            writeFileSync(manifestPath, JSON.stringify({
                ...real,
                files: [...real.files, { ...good, path: 'src/link.ts' }],
            }));
            const linked = checkPackage(out);
            if (linked.ok) throw new Error('a symlink was accepted');
            if (!linked.problems.some((p) => /not a regular file/.test(p))) throw new Error('the symlink was not named');
        } catch (error) {
            if (error.code !== 'EPERM') throw error;
        }

        // A manifest that is not a manifest fails closed instead of throwing.
        writeFileSync(manifestPath, 'not json');
        if (checkPackage(out).ok) throw new Error('invalid JSON verified');
        writeFileSync(manifestPath, JSON.stringify({ files: 'nope' }));
        if (checkPackage(out).ok) throw new Error('a missing files list verified');
    },
});

tests.push({
    name: 'the brief leads with what the package does not prove',
    run: async () => {
        const dir = fixture();
        const out = outDir(dir);
        const result = buildPackage({ projectRoot: dir, outDir: out, files: ['src/thing.ts'] });
        const brief = readFileSync(path.join(out, 'REVIEW.md'), 'utf8');
        if (!/does NOT show/.test(brief)) throw new Error('the brief does not mark its limits');
        if (!/not a running system/.test(brief)) throw new Error('the brief does not say nothing was run');
        if (!/W02/.test(brief)) throw new Error('the pending work package is not disclosed');
        if (!result.manifest.files[0].sha256.startsWith('0') && result.manifest.files[0].sha256.length !== 64) throw new Error('the manifest hash is not sha256');
        if (!brief.includes(renderBrief(result.manifest).split('\n')[0])) throw new Error('the brief is not the rendered brief');
    },
});

tests.push({
    name: 'the real repository produces a package with its commit recorded',
    run: async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'handoff-real-'));
        const result = spawnSync(process.execPath, ['scripts/handoff.mjs', '--out', dir, '--json'], { encoding: 'utf8' });
        if (result.status !== 0) throw new Error('handoff failed: ' + result.stderr + result.stdout);
        const summary = JSON.parse(result.stdout);
        const manifestPath = path.join(dir, 'MANIFEST.json');
        if (!existsSync(manifestPath)) throw new Error('no manifest was written');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (manifest.head.length !== 40) throw new Error('no commit was recorded');
        if (!manifest.boundary.excluded.includes('.env*')) throw new Error('the boundary does not state what is excluded');
        if (summary.files !== manifest.files.length) throw new Error('the summary disagrees with the manifest');
        const verify = spawnSync(process.execPath, ['scripts/handoff.mjs', '--check', dir], { encoding: 'utf8' });
        if (verify.status !== 0) throw new Error('the package does not verify: ' + verify.stdout + verify.stderr);
    },
});

export default tests;
