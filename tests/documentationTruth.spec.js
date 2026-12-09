/** W46 — the docs claim what the repository holds, and are checked for it. */

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];
const run = (args, options = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...options });

function sandbox() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'docs-'));
    mkdirSync(path.join(dir, 'scripts'));
    mkdirSync(path.join(dir, 'docs'));
    cpSync('scripts/check-docs.mjs', path.join(dir, 'scripts', 'check-docs.mjs'));
    cpSync('docs/CAPABILITIES.json', path.join(dir, 'docs', 'CAPABILITIES.json'));
    cpSync('docs/CAPABILITIES.md', path.join(dir, 'docs', 'CAPABILITIES.md'));
    cpSync('docs/IMPROVEMENT_STATUS.json', path.join(dir, 'docs', 'IMPROVEMENT_STATUS.json'));
    cpSync('package.json', path.join(dir, 'package.json'));
    // The registry names source and test files; create them so only the
    // property under test can fail.
    const registry = JSON.parse(readFileSync(path.join(dir, 'docs', 'CAPABILITIES.json'), 'utf8'));
    for (const cap of registry.capabilities) {
        for (const file of [...cap.where, ...cap.verified_by]) {
            const target = path.join(dir, file);
            if (existsSync(target)) continue; // the real file is already copied in
            mkdirSync(path.dirname(target), { recursive: true });
            if (!path.extname(file)) mkdirSync(target, { recursive: true });
            else writeFileSync(target, '// fixture');
        }
    }
    // A guide may document a command whose source lives outside the registry.
    mkdirSync(path.join(dir, 'src', 'utils'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'utils', 'preflight.ts'), '// fixture');
    return { dir, registry };
}

tests.push({
    name: 'the documentation passes its own checks',
    run: async () => {
        const result = run(['scripts/check-docs.mjs', '--json']);
        const report = JSON.parse(result.stdout);
        if (!report.ok) throw new Error('documentation problems: ' + report.problems.join('; '));
        if (report.capabilities < 10) throw new Error('the registry has only ' + report.capabilities + ' capabilities');
    },
});

tests.push({
    name: 'a link or script that does not exist is caught',
    run: async () => {
        const { dir } = sandbox();
        writeFileSync(path.join(dir, 'README.md'), [
            '# Fixture',
            '',
            'See [the runbook](docs/OPERATIONS.md) and run `npm run deploy:check`.',
            'Then run `npm run does-not-exist`.',
            'Use `node dist/utils/preflight.js` and `node dist/ghost.js`.',
        ].join('\n'));

        const result = run(['scripts/check-docs.mjs', '--json'], { cwd: dir });
        const report = JSON.parse(result.stdout);
        if (report.ok) throw new Error('a broken link, script and command all passed');
        const joined = report.problems.join('; ');
        if (!/broken links: .*OPERATIONS\.md/.test(joined)) throw new Error('the broken link was not reported: ' + joined);
        if (!/does-not-exist/.test(joined)) throw new Error('the missing npm script was not reported: ' + joined);
        if (!/ghost\.js/.test(joined)) throw new Error('the command with no source was not reported: ' + joined);
        if (/preflight\.js/.test(joined)) throw new Error('a command that does have a source was reported: ' + joined);
    },
});

tests.push({
    name: 'a hand-edited capability page is caught',
    run: async () => {
        const { dir } = sandbox();
        const page = path.join(dir, 'docs', 'CAPABILITIES.md');
        writeFileSync(page, readFileSync(page, 'utf8').replace('| implemented |', '| implemented! |'));
        const result = run(['scripts/check-docs.mjs', '--json'], { cwd: dir });
        const report = JSON.parse(result.stdout);
        if (report.ok) throw new Error('a hand-edited page passed');
        if (!report.problems.some((p) => /does not match the registry/.test(p))) {
            throw new Error('the mismatch was not reported: ' + report.problems.join('; '));
        }

        // Regenerating must fix it, so the page is never rewritten by hand.
        execFileSync(process.execPath, ['scripts/check-docs.mjs', '--write'], { cwd: dir });
        const after = JSON.parse(run(['scripts/check-docs.mjs', '--json'], { cwd: dir }).stdout);
        if (after.problems.some((p) => /does not match the registry/.test(p))) {
            throw new Error('the page still disagrees after regeneration: ' + after.problems.join('; '));
        }
    },
});

tests.push({
    name: 'a capability without evidence or a limitation is caught',
    run: async () => {
        const { dir, registry } = sandbox();

        registry.capabilities[0].where = ['src/does-not-exist.ts'];
        writeFileSync(path.join(dir, 'docs', 'CAPABILITIES.json'), JSON.stringify(registry, null, 2));
        const missingFile = JSON.parse(run(['scripts/check-docs.mjs', '--json'], { cwd: dir }).stdout);
        if (missingFile.ok) throw new Error('a capability pointing at a missing file passed');
        if (!missingFile.problems.some((p) => /does-not-exist\.ts/.test(p))) {
            throw new Error('the missing file was not named');
        }

        registry.capabilities[0].where = ['src/placeholder.ts'];
        mkdirSync(path.join(dir, 'src'), { recursive: true });
        writeFileSync(path.join(dir, 'src', 'placeholder.ts'), '// fixture');
        registry.capabilities[1].status = 'partial';
        registry.capabilities[1].limitations = [];
        delete registry.capabilities[1].verified_by;
        writeFileSync(path.join(dir, 'docs', 'CAPABILITIES.json'), JSON.stringify(registry, null, 2));
        const vague = JSON.parse(run(['scripts/check-docs.mjs', '--json'], { cwd: dir }).stdout);
        if (vague.ok) throw new Error('a partial capability with no limitation or tests passed');
        if (!vague.problems.some((p) => /verified_by/.test(p))) throw new Error('the missing test list was not reported');
    },
});

tests.push({
    name: 'a ledger claim without evidence is caught',
    run: async () => {
        const { dir } = sandbox();
        const ledgerPath = path.join(dir, 'docs', 'IMPROVEMENT_STATUS.json');
        const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
        const verified = ledger.work_packages.find((w) => w.status === 'verified');
        verified.commit = null;
        verified.tests = [];
        writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));

        const result = run(['scripts/check-docs.mjs', '--json'], { cwd: dir });
        const report = JSON.parse(result.stdout);
        if (report.ok) throw new Error('a verified package with no commit or tests passed');
        if (!report.problems.some((p) => /without a commit/.test(p))) throw new Error('the missing commit was not reported');
        if (!report.problems.some((p) => /without recorded tests/.test(p))) throw new Error('the missing tests were not reported');
    },
});

tests.push({
    name: 'the registry is honest about what is not finished',
    run: async () => {
        const registry = JSON.parse(readFileSync('docs/CAPABILITIES.json', 'utf8'));
        for (const cap of registry.capabilities) {
            if (cap.status === 'implemented' && cap.verified_by.length === 0) {
                throw new Error(cap.id + ' claims implemented with no test');
            }
            if (cap.status !== 'implemented' && (cap.limitations ?? []).length === 0) {
                throw new Error(cap.id + ' claims ' + cap.status + ' without saying why');
            }
        }
        const page = readFileSync(path.join('docs', 'CAPABILITIES.md'), 'utf8');
        if (!/Generated by scripts\/check-docs.mjs/.test(page)) throw new Error('the page does not say it is generated');
    },
});

export default tests;
