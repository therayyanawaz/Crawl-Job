#!/usr/bin/env node
/**
 * W45 — a deployment that can be checked before it is trusted.
 *
 * These files describe the same release in four languages (Dockerfile,
 * compose, systemd units, shell scripts). They drift silently: a Node version
 * bumped in .nvmrc but not in the unit, a healthcheck pointing at a file that
 * was renamed, a rollback script whose marker nothing writes. Each check below
 * asserts one agreement that a reviewer would otherwise have to notice by eye.
 *
 * Usage: node scripts/verify-deploy.mjs [--json]   exit 0 clean, 1 problems
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const checked = [];

const read = (rel) => (existsSync(path.join(ROOT, rel)) ? readFileSync(path.join(ROOT, rel), 'utf8') : null);

function check(name, fn) {
    checked.push(name);
    try {
        fn();
    } catch (err) {
        problems.push(`${name}: ${err.message}`);
    }
}

const dockerfile = read('Dockerfile') ?? '';
const compose = read('docker-compose.yml') ?? '';
const unit = read('deploy/crawl-job.service') ?? '';
const timer = read('deploy/crawl-job.timer') ?? '';
const deploySh = read('deploy/deploy.sh') ?? '';
const setupServerSh = read('scripts/setup-server.sh') ?? '';
const rollbackSh = read('deploy/rollback.sh') ?? '';
const dockerignore = read('.dockerignore') ?? '';
const nvmrc = (read('.nvmrc') ?? '').trim().replace(/^v/, '');
const pkg = JSON.parse(read('package.json') ?? '{}');

function nodeVersionFromUnit() {
    const match = unit.match(/versions\/node\/v([0-9]+\.[0-9]+\.[0-9]+)\/bin/);
    if (!match) throw new Error('the unit does not pin a Node version in its PATH');
    return match[1];
}

check('one Node version everywhere', () => {
    if (!nvmrc) throw new Error('.nvmrc does not name a version');
    const dockerArg = dockerfile.match(/ARG NODE_VERSION=([0-9.]+)/);
    if (!dockerArg) throw new Error('the Dockerfile does not pin NODE_VERSION');
    const unitVersion = nodeVersionFromUnit();
    const versions = new Set([nvmrc, dockerArg[1], unitVersion]);
    if (versions.size !== 1) {
        throw new Error(`versions disagree: .nvmrc=${nvmrc}, Dockerfile=${dockerArg[1]}, unit=${unitVersion}`);
    }
    const engines = pkg.engines?.node ?? '';
    const minimum = engines.match(/>=\s*([0-9.]+)/);
    if (!minimum) throw new Error('package.json declares no minimum Node version');
    const [maj, min] = nvmrc.split('.').map(Number);
    const [reqMaj, reqMin] = minimum[1].split('.').map(Number);
    if (maj < reqMaj || (maj === reqMaj && min < reqMin)) {
        throw new Error(`.nvmrc ${nvmrc} does not satisfy engines.node ${engines}`);
    }
});

check('containers and the host use the same health probe', () => {
    const probe = 'dist/healthcheck.js';
    if (!dockerfile.includes(`CMD node ${probe}`)) throw new Error('the image declares no HEALTHCHECK using the shared probe');
    if (!compose.includes(probe)) throw new Error('the compose healthcheck does not use the shared probe');
    if (!unit.includes(`node ${probe}`)) throw new Error('the unit does not run the shared probe');
    if (!deploySh.includes(probe)) throw new Error('deploy.sh does not verify health with the shared probe');
    if (!existsSync(path.join(ROOT, 'src', 'healthcheck.ts'))) throw new Error('the probe source is missing');
});

check('every file the deployment references exists', () => {
    const referenced = new Set();
    for (const doc of [dockerfile, compose, unit, timer]) {
        for (const match of doc.matchAll(/\b(dist\/[A-Za-z0-9_./-]+\.js)\b/g)) referenced.add(match[1]);
        // `deploy/crawl-job.{service,timer}` is a shell brace expansion, not a path.
        const withoutBraces = doc.replace(/\{[^}]*\}/g, '');
        for (const match of withoutBraces.matchAll(/\b((?:deploy|scripts)\/[A-Za-z0-9_.-]+\.(?:sh|js|mjs|ts|service|timer))\b/g)) referenced.add(match[1]);
    }
    for (const rel of referenced) {
        const source = rel.startsWith('dist/') ? 'src/' + rel.slice(5).replace(/\.js$/, '.ts') : rel;
        if (!existsSync(path.join(ROOT, rel)) && !existsSync(path.join(ROOT, source))) {
            throw new Error(`${rel} is referenced but does not exist (also tried ${source})`);
        }
    }
});

check('the image build keeps the files it needs', () => {
    const required = ['package.json', 'package-lock.json', 'tsconfig.json', 'src/'];
    const ignored = dockerignore
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    for (const file of required) {
        if (ignored.includes(file)) throw new Error(`.dockerignore excludes ${file}, which the build needs`);
    }
    // The runtime image copies dist/, so the build stage must still produce it.
    if (!/RUN npx tsc/.test(dockerfile)) throw new Error('the Dockerfile never compiles the sources');
});

check('scheduling is a timer that can catch up', () => {
    if (!timer) throw new Error('deploy/crawl-job.timer is missing');
    if (!/Persistent=true/.test(timer)) throw new Error('the timer does not catch up on a missed run');
    const scheduled = timer.match(/^Unit=(\S+)$/m)?.[1];
    if (!scheduled) throw new Error('the timer names no unit');
    if (!existsSync(path.join(ROOT, 'deploy', scheduled))) {
        throw new Error(`the timer schedules ${scheduled}, which is not in deploy/`);
    }
});

check('a rollback target is recorded where the rollback looks', () => {
    if (!deploySh.includes('last-known-good.json')) throw new Error('deploy.sh records no last-known-good release');
    if (!rollbackSh.includes('last-known-good.json')) throw new Error('rollback.sh does not read the recorded release');
    if (!/--dry-run/.test(rollbackSh)) throw new Error('rollback.sh cannot be previewed');
    if (!/healthcheck\.js/.test(rollbackSh)) throw new Error('rollback.sh declares success without probing health');
});

check('the bootstrap script reuses the checked-in unit and the pinned Node', () => {
    // scripts/setup-server.sh is a second deployment path. If it keeps its
    // own copy of the unit, the two paths install different services: the
    // copy here once ran the sources with tsx while the checked-in unit
    // runs the compiled dist/main.js behind preflight and health probes.
    if (!setupServerSh) throw new Error('scripts/setup-server.sh is missing');
    if (!setupServerSh.includes('cp "${PROJECT_DIR}/deploy/crawl-job.service" "$SERVICE_FILE"')) {
        throw new Error('setup-server.sh does not copy deploy/crawl-job.service; it must reuse the checked-in unit instead of keeping its own copy');
    }
    // A fallback major version silently installs the wrong runtime when
    // .nvmrc is missing or unreadable. The exact pin is what the image,
    // the unit, CI and the other deploy scripts install.
    if (!/NODE_VERSION="\$\(tr -d '[^']*' < "\$\{PROJECT_DIR\}\/\.nvmrc"/.test(setupServerSh)) {
        throw new Error('setup-server.sh does not read the exact Node version from .nvmrc');
    }
    const fallback = setupServerSh.match(/\|\| echo "(v[0-9.]+)"/);
    if (!fallback) throw new Error('setup-server.sh reads .nvmrc but names no fallback version');
    if (fallback[1] !== 'v' + nvmrc) {
        throw new Error(`setup-server.sh fallback ${fallback[1]} disagrees with .nvmrc v${nvmrc}`);
    }
    // The install must use the pinned version, not any release of its major
    // version: a NodeSource `setup_22.x` URL installs the newest 22.x.
    if (/setup_\$\{[^}]*\}\.x|setup_[0-9]+\.x/.test(setupServerSh)) {
        throw new Error('setup-server.sh installs a NodeSource major version; it must install the exact version pinned by .nvmrc');
    }
    if (!setupServerSh.includes('nodejs.org/dist/${NODE_VERSION}')) {
        throw new Error('setup-server.sh does not download the pinned Node version from nodejs.org');
    }
    // The generated unit must carry the compiled entry point and both
    // probes, like deploy/crawl-job.service, not a tsx start from sources.
    if (setupServerSh.includes('--import tsx')) {
        throw new Error('setup-server.sh still generates a unit that runs the sources with tsx; it must copy deploy/crawl-job.service (dist/main.js)');
    }
});

check('deployment files are valid text', () => {
    for (const rel of ['Dockerfile', 'docker-compose.yml', 'deploy/crawl-job.service', 'deploy/crawl-job.timer']) {
        const text = read(rel);
        if (text === null) throw new Error(`${rel} is missing`);
        if (text.includes('\uFFFD')) throw new Error(`${rel} contains replacement characters (an encoding was applied twice)`);
        if (/^\s*<<<<<<<|^\s*=======|^\s*>>>>>>>/m.test(text)) throw new Error(`${rel} contains merge-conflict markers`);
    }
});

check('deployment files use LF line endings', () => {
    // Bash on Linux fails on a CRLF script (`$'\r': command not found`,
    // `set: pipefail\r`), and systemd/Docker expect LF too. Git with
    // core.autocrlf=true writes CRLF into the working tree on Windows, so
    // .gitattributes pins these files to LF; this check keeps them there.
    const lfFiles = [
        'deploy/crawl-job.service', 'deploy/crawl-job.timer',
        'deploy/deploy.sh', 'deploy/rollback.sh', 'deploy/setup.sh',
        'scripts/setup-ollama.sh', 'scripts/setup-server.sh',
        'Dockerfile', 'docker-compose.yml', '.nvmrc',
    ];
    const attributes = read('.gitattributes') ?? '';
    if (!attributes.includes('eol=lf')) {
        throw new Error('.gitattributes does not pin LF line endings (eol=lf) for the deployment files');
    }
    for (const rel of lfFiles) {
        const text = read(rel);
        if (text === null) throw new Error(`${rel} is missing`);
        if (text.includes('\r')) {
            throw new Error(`${rel} contains CR characters (CRLF line endings); Bash and systemd on Linux reject them — keep LF (see .gitattributes)`);
        }
    }
});

const asJson = process.argv.includes('--json');
if (asJson) {
    console.log(JSON.stringify({ ok: problems.length === 0, checked: checked.length, problems }, null, 2));
} else {
    for (const problem of problems) console.log(`  ✗ ${problem}`);
    console.log(problems.length === 0
        ? `✓ ${checked.length} deployment agreement(s) hold`
        : `${problems.length} deployment problem(s) across ${checked.length} check(s)`);
}
process.exit(problems.length === 0 ? 0 : 1);
