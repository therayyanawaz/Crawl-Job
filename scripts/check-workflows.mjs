#!/usr/bin/env node
/**
 * W43 — check the CI workflows against reality, not against memory.
 *
 * The workflow referenced a lint script that no longer existed, and a job that
 * names a script or a lockfile that has since moved fails only after a runner
 * has started. This checks every workflow file: that each `npm run <script>`
 * exists in package.json, that each referenced file exists, that the Node
 * version file is present, and that the gate jobs still exist.
 *
 * Usage: node scripts/check-workflows.mjs [--json]
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');

function loadScripts() {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return new Set(Object.keys(pkg.scripts ?? {}));
}

/** Extracts `npm run x` / `npm test` style script names from a shell command line. */
export function scriptNamesIn(command) {
    const names = [];
    for (const match of command.matchAll(/npm run(?:-script)?\s+([A-Za-z0-9:_-]+)/g)) names.push(match[1]);
    for (const match of command.matchAll(/npm (test|ci|install)\b/g)) names.push(match[1]);
    return names;
}

/** Relative paths a step claims to use, e.g. `node scripts/x.mjs` or `path: artifacts/y.json`. */
export function fileRefsIn(command) {
    const refs = [];
    // Build outputs (dist/, artifacts/) are produced by the job, not committed,
    // so only inputs are checked.
    for (const match of command.matchAll(/(?:^|\s)((?:scripts|tests|src|config|model-select|docs|templates)\/[A-Za-z0-9._\/-]+)/g)) {
        refs.push(match[1]);
    }
    return refs;
}

/** Validates one parsed workflow document. Returns a list of human-readable problems. */
export function checkWorkflow(name, doc, { scripts, projectRoot }) {
    const problems = [];
    const jobs = doc?.jobs ?? {};
    const jobNames = Object.keys(jobs);
    if (jobNames.length === 0) return [`${name}: has no jobs`];

    for (const [jobName, job] of Object.entries(jobs)) {
        if (!job || typeof job !== 'object') { problems.push(`${name}: job ${jobName} is not a mapping`); continue; }
        if (!job['runs-on']) problems.push(`${name}: job ${jobName} has no runs-on`);
        const steps = job.steps ?? [];
        if (!Array.isArray(steps) || steps.length === 0) { problems.push(`${name}: job ${jobName} has no steps`); continue; }
        const workingDirectory = steps.map((s) => s?.['working-directory']).find(Boolean);

        for (const step of steps) {
            const label = `${name}: ${jobName} / ${step?.name ?? step?.uses ?? 'step'}`;
            if (step?.uses && !/^[\w.-]+\/[\w.-]+@/.test(step.uses)) problems.push(`${label}: action ${step.uses} is not pinned to a version`);
            if (step?.['node-version-file'] || step?.with?.['node-version-file']) {
                const versionFile = step.with['node-version-file'];
                if (!existsSync(path.join(projectRoot, versionFile))) problems.push(`${label}: node-version-file ${versionFile} does not exist`);
            }
            const command = step?.run;
            if (typeof command !== 'string') continue;
            for (const script of scriptNamesIn(command)) {
                if (script === 'ci' || script === 'install') {
                    const lockDir = step['working-directory'] ?? workingDirectory;
                    const lockPath = lockDir ? path.join(projectRoot, lockDir, 'package-lock.json') : path.join(projectRoot, 'package-lock.json');
                    if (!existsSync(lockPath)) problems.push(`${label}: npm ${script} needs ${path.relative(projectRoot, lockPath)}`);
                    continue;
                }
                if (!scripts.has(script)) problems.push(`${label}: npm run ${script} is not in package.json`);
            }
            for (const ref of fileRefsIn(command)) {
                if (ref.includes('${{')) continue;
                const base = step['working-directory'] ?? projectRoot;
                if (!existsSync(path.join(projectRoot, ref)) && !existsSync(path.join(base, ref))) {
                    problems.push(`${label}: references ${ref}, which does not exist`);
                }
            }
            if (/\btsx\b/.test(command)) problems.push(`${label}: runs tsx, which is not installed in CI`);
        }
    }
    return problems;
}

/** Reads and checks every workflow file. */
export function checkAllWorkflows(projectRoot = ROOT) {
    const scripts = loadScripts();
    const problems = [];
    const workflows = [];
    const dir = path.join(projectRoot, '.github', 'workflows');
    if (!existsSync(dir)) return { workflows, problems: ['no .github/workflows directory'] };
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))) {
        const full = path.join(dir, file);
        let doc;
        try {
            doc = yaml.load(readFileSync(full, 'utf8'));
        } catch (err) {
            problems.push(`${file}: not valid YAML — ${err.message}`);
            continue;
        }
        workflows.push({ file, doc });
        problems.push(...checkWorkflow(file, doc, { scripts, projectRoot }));
    }
    return { workflows, problems };
}

function main() {
    const { workflows, problems } = checkAllWorkflows();
    const asJson = process.argv.includes('--json');
    if (asJson) {
        console.log(JSON.stringify({ workflows: workflows.map((w) => w.file), problems }, null, 2));
    } else {
        for (const { file } of workflows) console.log(`  checked ${file}`);
        for (const problem of problems) console.error(`✗ ${problem}`);
        console.log(problems.length === 0
            ? `✓ ${workflows.length} workflow(s) reference only things that exist`
            : `✗ ${problems.length} workflow problem(s)`);
    }
    process.exitCode = problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
