#!/usr/bin/env node
/**
 * W47 — a handoff package a reviewer can trust, and a boundary they cannot
 * step over by accident.
 *
 * The package contains only what is needed to review a change: the changed
 * files themselves (not the repository), a manifest of their hashes, the
 * improvement ledger's own account of what is proven, and a brief that says
 * the plainest thing first — what this package does NOT demonstrate.
 *
 * Three rules the code enforces rather than documents:
 *   1. an allow-list decides what may be included; .env, storage/, reports/,
 *      node_modules and anything outside src/tests/docs/scripts/config/deploy
 *      can never enter a package;
 *   2. a secret-shaped string in an included file aborts the build (exit 2) —
 *      a package is never produced with a credential in it;
 *   3. --check re-hashes an existing package, so a reviewer can tell whether
 *      the files they read are the files that were handed over.
 *
 * Usage:
 *   node scripts/handoff.mjs                     # package the worktree changes
 *   node scripts/handoff.mjs --base <commit>     # diff against a base commit
 *   node scripts/handoff.mjs --out <dir>         # where to write
 *   node scripts/handoff.mjs --check <dir>       # verify an existing package
 *   node scripts/handoff.mjs --json
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_PREFIXES = ['src/', 'tests/', 'scripts/', 'docs/', 'config/', 'deploy/', 'migrations/'];
const ALLOWED_ROOT_FILES = [
    'README.md', 'package.json', 'package-lock.json', 'tsconfig.json',
    'Dockerfile', 'docker-compose.yml', '.dockerignore', '.nvmrc',
];

const SECRET_PATTERNS = [
    { name: 'OpenAI-style key', pattern: /\bsk-[A-Za-z0-9]{20,}\b/ },
    { name: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'credential in a URL', pattern: /\b[a-z]+:\/\/[^/\s:@]+:[^/\s@]{6,}@/i },
    { name: 'Serper key assignment', pattern: /SERPER_API_KEY\s*=\s*[A-Za-z0-9]{16,}/ },
];

export function scanForSecrets(text) {
    const found = [];
    for (const { name, pattern } of SECRET_PATTERNS) {
        const match = text.match(pattern);
        if (match) found.push({ kind: name });
    }
    return found;
}

export function isAllowed(rel) {
    const normalised = rel.split(path.sep).join('/');
    if (normalised.startsWith('..') || path.isAbsolute(normalised)) return false;
    if (normalised.split('/').some((part) => part === 'node_modules' || part === '.git')) return false;
    // An env file is never reviewable, wherever it sits (src/.env.local included).
    if ((normalised.split('/').pop() ?? '').startsWith('.env')) return false;
    if (/^(storage\/|reports\/|logs\/|data\/|artifacts\/|dist\/)/.test(normalised)) return false;
    if (ALLOWED_ROOT_FILES.includes(normalised)) return true;
    return ALLOWED_PREFIXES.some((prefix) => normalised.startsWith(prefix));
}

function git(args, cwd = ROOT) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function changedFiles(base) {
    const args = base ? ['diff', '--name-only', base + '...HEAD'] : ['diff', '--name-only', 'HEAD'];
    const output = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return [...new Set([...output.split('\n'), ...untracked.split('\n')].filter(Boolean))].sort();
}

function sha256(buffer) {
    return createHash('sha256').update(buffer).digest('hex');
}

function readLedger(projectRoot) {
    const file = path.join(projectRoot, 'docs', 'IMPROVEMENT_STATUS.json');
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
}

export function buildPackage({ projectRoot, base, outDir, files }) {
    const included = [];
    const refused = [];
    const skipped = [];

    // Files are staged beside the final tree and swapped in only at the end:
    // a refused build leaves no half-written package, and a rebuild cannot keep
    // files from the previous run that the manifest no longer lists.
    const filesDir = path.join(outDir, 'files');
    const stagingDir = path.join(outDir, '.files-staging');
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });

    for (const rel of files) {
        if (!isAllowed(rel)) {
            skipped.push({ path: rel, reason: 'outside the handoff allow-list' });
            continue;
        }
        const abs = path.join(projectRoot, rel);
        if (!existsSync(abs)) {
            skipped.push({ path: rel, reason: 'deleted in this change' });
            continue;
        }
        const stat = statSync(abs);
        if (!stat.isFile()) {
            skipped.push({ path: rel, reason: 'not a file' });
            continue;
        }
        const buffer = readFileSync(abs);
        if (buffer.length > 2_000_000) {
            skipped.push({ path: rel, reason: 'larger than 2 MB; review it in the repository' });
            continue;
        }
        const secrets = scanForSecrets(buffer.toString('utf8'));
        if (secrets.length > 0) {
            refused.push({ path: rel, secrets: secrets.map((s) => s.kind) });
            continue;
        }
        const target = path.join(stagingDir, rel);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, buffer);
        included.push({ path: rel, sha256: sha256(buffer), bytes: buffer.length });
    }

    if (refused.length > 0) {
        rmSync(stagingDir, { recursive: true, force: true });
        return { ok: false, refused, included, skipped };
    }

    rmSync(filesDir, { recursive: true, force: true });
    renameSync(stagingDir, filesDir);

    const ledger = readLedger(projectRoot);
    const verified = (ledger?.work_packages ?? []).filter((w) => w.status === 'verified');
    const pending = (ledger?.work_packages ?? []).filter((w) => w.status !== 'verified');

    const manifest = {
        version: 1,
        generatedAt: new Date().toISOString(),
        base: base ?? 'HEAD',
        head: git(['rev-parse', 'HEAD'], projectRoot),
        files: included,
        skipped,
        ledger: {
            verified: verified.map((w) => ({ task_id: w.task_id, commit: w.commit ?? null, tests: w.tests?.length ?? 0 })),
            pending: pending.map((w) => w.task_id),
        },
        boundary: {
            included: 'changed files under src, tests, scripts, docs, config, deploy, migrations and a few root files',
            excluded: ['.env*', 'storage/', 'reports/', 'logs/', 'data/', 'dist/', 'artifacts/', 'node_modules/', '.git/'],
            secretScan: 'the package is refused if any included file matches a credential pattern',
            reproducible: 'file hashes are deterministic; --check re-hashes a package against what was handed over',
        },
    };

    writeFileSync(path.join(outDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    writeFileSync(path.join(outDir, 'REVIEW.md'), renderBrief(manifest), 'utf8');
    return { ok: true, manifest, dir: outDir };
}

export function renderBrief(manifest) {
    const lines = [
        '# Review request',
        '',
        'Generated from the repository at ' + manifest.head + ' (base ' + manifest.base + ').',
        'It contains only the files that changed, under a fixed allow-list.',
        '',
        '## What this package does NOT show',
        '',
        '- It is not a running system: no database, network or browser was involved in producing it.',
        '- Test results are recorded in docs/IMPROVEMENT_STATUS.json; they are claims, and the tests are in tests/.',
        '- Anything the ledger lists as pending is unfinished. A file existing is not proof that it works.',
        '- Live portal behaviour and provider credentials cannot be verified from these files at all.',
        '',
        '## How to verify',
        '',
        '```bash',
        'npm ci',
        'npm run build',
        'npm test',
        'npm run docs:check',
        'npm run deploy:check',
        '```',
        '',
        '## Files in this package',
        '',
        '| File | SHA-256 | Bytes |',
        '| --- | --- | --- |',
    ];
    for (const file of manifest.files) {
        lines.push('| ' + file.path + ' | ' + file.sha256.slice(0, 16) + '... | ' + file.bytes + ' |');
    }
    if (manifest.skipped.length > 0) {
        lines.push('', '## Deliberately not included', '');
        for (const skip of manifest.skipped) lines.push('- ' + skip.path + ' — ' + skip.reason);
    }
    lines.push('', '## Ledger at handoff time', '');
    lines.push('- Verified work packages: ' + manifest.ledger.verified.length);
    lines.push('- Still pending: ' + (manifest.ledger.pending.join(', ') || 'none'));
    lines.push('', '## What is asked of the reviewer', '');
    lines.push('1. Read REVIEW.md and MANIFEST.json first; the hashes are what was handed over.');
    lines.push('2. Run the commands above in the repository at the recorded commit.');
    lines.push('3. Report findings as: file, what is wrong, why it matters, and how you would check it.');
    lines.push('4. Say explicitly when something cannot be checked from the package alone.');
    return lines.join('\n') + '\n';
}

/**
 * Resolve a manifest-supplied path under `base`, or return null when it would
 * escape. A package is opened by the person receiving it, so the manifest is
 * untrusted input: `../../../etc/passwd`, `C:/Windows/...`, `..\x` and an
 * absolute path must all be refused before any read happens.
 */
function resolveInside(base, rel) {
    if (typeof rel !== 'string' || rel.length === 0) return null;
    if (rel.includes('\0')) return null;
    if (rel.startsWith('/') || rel.startsWith('\\')) return null;
    if (/^[A-Za-z]:/.test(rel)) return null;
    const parts = rel.split(/[\\/]+/);
    if (parts.some((part) => part === '..')) return null;
    const abs = path.resolve(base, rel);
    const inside = path.relative(base, abs);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    return abs;
}

export function checkPackage(dir) {
    const manifestPath = path.join(dir, 'MANIFEST.json');
    if (!existsSync(manifestPath)) return { ok: false, problems: ['MANIFEST.json is missing'] };

    let manifest;
    try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
        return { ok: false, problems: ['MANIFEST.json is not valid JSON'] };
    }
    if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files)) {
        return { ok: false, problems: ['MANIFEST.json has no files list'] };
    }

    const filesDir = path.join(dir, 'files');
    const problems = [];
    const listed = new Set();

    for (const file of manifest.files) {
        const rel = file && typeof file === 'object' ? file.path : undefined;
        const abs = resolveInside(filesDir, rel);
        if (!abs) {
            problems.push(String(rel) + ' is listed with a path outside the package');
            continue;
        }
        if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
            problems.push(String(rel) + ' has no usable sha256 in the manifest');
            continue;
        }
        listed.add(abs);
        let stat;
        try {
            stat = lstatSync(abs);
        } catch {
            problems.push(rel + ' is listed but missing');
            continue;
        }
        // A symlink could point out of the package after the manifest was written.
        if (stat.isSymbolicLink() || !stat.isFile()) {
            problems.push(rel + ' is not a regular file');
            continue;
        }
        if (sha256(readFileSync(abs)) !== file.sha256) problems.push(rel + ' does not match its recorded hash');
    }

    if (existsSync(filesDir)) {
        const walk = (current) => {
            for (const entry of readdirSync(current, { withFileTypes: true })) {
                const abs = path.join(current, entry.name);
                if (entry.isDirectory()) walk(abs);
                else if (!listed.has(path.resolve(abs))) {
                    problems.push(path.relative(filesDir, abs) + ' is present but not listed');
                }
            }
        };
        walk(filesDir);
    }
    return { ok: problems.length === 0, problems };
}

async function main() {
    const args = process.argv.slice(2);
    const flag = (name) => {
        const index = args.indexOf(name);
        return index >= 0 ? args[index + 1] : undefined;
    };

    if (args.includes('--check')) {
        const checkTarget = flag('--check');
        if (!checkTarget || checkTarget.startsWith('-')) {
            // `npm run handoff:check` has no default folder; building a package
            // instead of checking one would be a silent wrong answer.
            console.error('usage: node scripts/handoff.mjs --check <package folder>');
            process.exit(2);
        }
        const dir = path.isAbsolute(checkTarget) ? checkTarget : path.join(ROOT, checkTarget);
        const result = checkPackage(dir);
        if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
        else if (result.ok) console.log('OK package matches its manifest: ' + path.relative(ROOT, dir));
        else for (const problem of result.problems) console.log('  x ' + problem);
        process.exit(result.ok ? 0 : 1);
    }

    const base = flag('--base');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.resolve(ROOT, flag('--out') ?? path.join('storage', 'handoff', stamp));
    mkdirSync(outDir, { recursive: true });

    const files = changedFiles(base);
    const result = buildPackage({ projectRoot: ROOT, base, outDir, files });

    if (!result.ok) {
        for (const refused of result.refused) {
            console.log('  x ' + refused.path + ' looks like it contains a credential (' + refused.secrets.join(', ') + '); package not written');
        }
        process.exit(2);
    }

    if (process.argv.includes('--json')) {
        console.log(JSON.stringify({ dir: outDir, files: result.manifest.files.length, skipped: result.manifest.skipped.length, ledger: result.manifest.ledger }, null, 2));
        return;
    }
    console.log('Handoff package: ' + path.relative(ROOT, outDir));
    console.log('  ' + result.manifest.files.length + ' file(s) included, ' + result.manifest.skipped.length + ' left out');
    console.log('  head ' + result.manifest.head + ', base ' + result.manifest.base);
    console.log('  verified packages recorded: ' + result.manifest.ledger.verified.length + ', pending: ' + (result.manifest.ledger.pending.join(', ') || 'none'));
    console.log('  verify it later with: node scripts/handoff.mjs --check ' + path.relative(ROOT, outDir));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    await main();
}
