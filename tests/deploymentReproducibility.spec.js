/** W45 — the deployment can be checked before it is trusted, and recovered. */

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];
const run = (args, options = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...options });

tests.push({
    name: 'the checked-in deployment agrees with itself',
    run: async () => {
        const result = run(['scripts/verify-deploy.mjs', '--json']);
        const report = JSON.parse(result.stdout);
        if (!report.ok) throw new Error('deployment problems: ' + report.problems.join('; '));
        if (report.checked < 6) throw new Error('only ' + report.checked + ' checks ran');
    },
});

tests.push({
    name: 'a Node version bumped in one place is caught',
    run: async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-drift-'));
        for (const rel of ['Dockerfile', 'docker-compose.yml', '.dockerignore', '.nvmrc', 'package.json']) {
            cpSync(rel, path.join(dir, rel));
        }
        mkdirSync(path.join(dir, 'deploy'));
        for (const rel of ['crawl-job.service', 'crawl-job.timer', 'deploy.sh', 'rollback.sh', 'setup.sh']) {
            cpSync(path.join('deploy', rel), path.join(dir, 'deploy', rel));
        }
        mkdirSync(path.join(dir, 'scripts'));
        cpSync('scripts/verify-deploy.mjs', path.join(dir, 'scripts', 'verify-deploy.mjs'));
        cpSync('scripts/setup-server.sh', path.join(dir, 'scripts', 'setup-server.sh'));
        cpSync('scripts/setup-ollama.sh', path.join(dir, 'scripts', 'setup-ollama.sh'));
        cpSync('.gitattributes', path.join(dir, '.gitattributes'));
        mkdirSync(path.join(dir, 'src'));
        writeFileSync(path.join(dir, 'src', 'healthcheck.ts'), '// placeholder');

        // Bump only the image: .nvmrc and the unit still say 22.23.1.
        const dockerfile = readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
        writeFileSync(path.join(dir, 'Dockerfile'), dockerfile.replace('ARG NODE_VERSION=22.23.1', 'ARG NODE_VERSION=24.1.0'));

        const result = run(['scripts/verify-deploy.mjs', '--json'], { cwd: dir });
        if (result.status === 0) throw new Error('a version drift passed the check');
        const report = JSON.parse(result.stdout);
        if (!report.problems.some((p) => /versions disagree/.test(p))) {
            throw new Error('the failure did not name the version drift: ' + report.problems.join('; '));
        }
    },
});

tests.push({
    name: 'a bootstrap script that drifts from the unit or the Node pin is caught',
    run: async () => {
        const stage = (mutate) => {
            const dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-bootstrap-drift-'));
            for (const rel of ['Dockerfile', 'docker-compose.yml', '.dockerignore', '.nvmrc', 'package.json']) {
                cpSync(rel, path.join(dir, rel));
            }
            mkdirSync(path.join(dir, 'deploy'));
            for (const rel of ['crawl-job.service', 'crawl-job.timer', 'deploy.sh', 'rollback.sh', 'setup.sh']) {
                cpSync(path.join('deploy', rel), path.join(dir, 'deploy', rel));
            }
            mkdirSync(path.join(dir, 'scripts'));
            cpSync('scripts/verify-deploy.mjs', path.join(dir, 'scripts', 'verify-deploy.mjs'));
            cpSync('scripts/setup-ollama.sh', path.join(dir, 'scripts', 'setup-ollama.sh'));
            cpSync('.gitattributes', path.join(dir, '.gitattributes'));
            const scriptPath = path.join(dir, 'scripts', 'setup-server.sh');
            writeFileSync(scriptPath, mutate(readFileSync('scripts/setup-server.sh', 'utf8')));
            mkdirSync(path.join(dir, 'src'));
            writeFileSync(path.join(dir, 'src', 'healthcheck.ts'), '// placeholder');
            // The unit guards every start with this probe; the
            // referenced-files check requires its source to exist too.
            mkdirSync(path.join(dir, 'src', 'utils'));
            writeFileSync(path.join(dir, 'src', 'utils', 'preflight.ts'), '// placeholder');
            writeFileSync(path.join(dir, 'src', 'main.ts'), '// placeholder');
            return dir;
        };
        const verdict = (dir) => {
            const result = run(['scripts/verify-deploy.mjs', '--json'], { cwd: dir });
            if (result.status === 0) return { ok: true, problems: [] };
            return { ok: false, problems: JSON.parse(result.stdout).problems };
        };

        // The unmodified script passes: the check names a real agreement.
        const clean = verdict(stage((text) => text));
        if (!clean.ok) throw new Error('the unmodified setup-server.sh failed the check: ' + clean.problems.join('; '));

        // A heredoc unit of its own, as the script once had, must fail.
        const ownUnit = verdict(stage((text) => text
            .replace('cp "${PROJECT_DIR}/deploy/crawl-job.service" "$SERVICE_FILE"', 'cat > "$SERVICE_FILE" << SERVICEEOF\nExecStart=$(which node) --import tsx src/main.ts --verbose\nSERVICEEOF')));
        if (ownUnit.ok || !ownUnit.problems.some((p) => /does not copy deploy\/crawl-job\.service/.test(p))) {
            throw new Error('a bootstrap script with its own unit copy passed: ' + ownUnit.problems.join('; '));
        }

        // A hardcoded fallback (or a major-version install) must fail.
        const majorOnly = verdict(stage((text) => text
            .replace('NODE_VERSION="$(tr -d ', 'NODE_MAJOR_VERSION=22\nNODE_VERSION="v${NODE_MAJOR_VERSION}.0.0"\n# $(tr -d ')));
        if (majorOnly.ok || !majorOnly.problems.some((p) => /does not read the exact Node version from \.nvmrc/.test(p))) {
            throw new Error('a bootstrap script that ignores .nvmrc passed: ' + majorOnly.problems.join('; '));
        }

        // A fallback that disagrees with .nvmrc must fail.
        const badFallback = verdict(stage((text) => text.replace('|| echo "v22.23.1"', '|| echo "v20.19.0"')));
        if (badFallback.ok || !badFallback.problems.some((p) => /fallback v20\.19\.0 disagrees with \.nvmrc/.test(p))) {
            throw new Error('a bootstrap script with a stale fallback passed: ' + badFallback.problems.join('; '));
        }
    },
});

tests.push({
    name: 'the probe fails on a broken install and on a critical crawl',
    run: async () => {
        const healthy = run(['dist/healthcheck.js']);
        if (healthy.status !== 0) throw new Error('the probe failed on a healthy install: ' + healthy.stdout);
        const report = JSON.parse(healthy.stdout);
        if (report.checks[0].name !== 'installation') throw new Error('the probe did not check the installation first');
        if (report.checks.some((c) => c.name === 'last_crawl' && !c.skipped)) throw new Error('the probe judged a crawl it was not asked about');

        const dir = mkdtempSync(path.join(os.tmpdir(), 'probe-'));
        // CRAWLEE_STORAGE_DIR is the storage root itself, not a directory under it.
        writeFileSync(path.join(dir, 'metrics-snapshot.json'), JSON.stringify({
            snapshotAt: new Date().toISOString(),
            flushedAt: new Date().toISOString(),
            requestsStarted: 100,
            requestsSucceeded: 5,
            requestsFailed: 95,
            jobsExtracted: 0,
            jobsDeduplicated: 0,
            jobsStored: 0,
            jobsPersistenceFailed: 40,
            rateLimitHits: 60,
            averageLoadLatencyMs: 9000,
        }));
        const critical = run(['dist/healthcheck.js'], { env: { ...process.env, CRAWLEE_STORAGE_DIR: dir, CRAWL_JOB_HEALTHCHECK_DATA: '1' } });
        if (critical.status !== 1) throw new Error('a critical crawl was reported healthy (exit ' + critical.status + ')');
        const criticalReport = JSON.parse(critical.stdout);
        const crawl = criticalReport.checks.find((c) => c.name === 'last_crawl');
        if (crawl.severity !== 'critical') throw new Error('the probe graded the crawl ' + crawl.severity);
    },
});

tests.push({
    name: 'the scheduled run catches up after downtime',
    run: async () => {
        const timer = readFileSync('deploy/crawl-job.timer', 'utf8');
        if (!/^Persistent=true$/m.test(timer)) throw new Error('the timer drops a run missed while the host was off');
        if (!/^Unit=crawl-job\.service$/m.test(timer)) throw new Error('the timer does not name the service unit');
        const unit = readFileSync('deploy/crawl-job.service', 'utf8');
        if (!/dist\/healthcheck\.js/.test(unit)) throw new Error('the unit starts without probing health');
    },
});

tests.push({
    name: 'a deploy records its release and the rollback can preview one',
    run: async () => {
        const deploy = readFileSync('deploy/deploy.sh', 'utf8');
        if (!/last-known-good\.json\.tmp/.test(deploy) || !/mv .*last-known-good/.test(deploy)) {
            throw new Error('the release marker is not written atomically');
        }
        if (!/healthcheck\.js/.test(deploy)) throw new Error('the release is recorded without a health check');

        // No marker and no commit: the rollback must refuse rather than guess.
        const dir = mkdtempSync(path.join(os.tmpdir(), 'rollback-'));
        mkdirSync(path.join(dir, 'deploy'));
        cpSync('deploy/rollback.sh', path.join(dir, 'deploy', 'rollback.sh'));
        mkdirSync(path.join(dir, 'storage'));
        const refused = spawnSync('bash', ['deploy/rollback.sh'], { cwd: dir, encoding: 'utf8' });
        if (refused.status !== 2) throw new Error('rollback without a target exited ' + refused.status + ', expected 2');
        if (!/No rollback marker/.test(refused.stdout + refused.stderr)) throw new Error('the refusal did not explain itself');
    },
});

tests.push({
    name: 'the deployment documents how to recover',
    run: async () => {
        const docs = readFileSync(path.join('docs', 'OPERATIONS.md'), 'utf8');
        for (const phrase of ['crawl-job.timer', 'deploy:check', 'rollback.sh', 'dist/healthcheck.js']) {
            if (!docs.includes(phrase)) throw new Error('OPERATIONS.md never mentions ' + phrase);
        }
    },
});

export default tests;
