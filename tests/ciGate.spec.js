/** W43 — the CI workflows are checked against the repository they describe. */

import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];

tests.push({
    name: 'every workflow references scripts, files and actions that exist',
    run: async () => {
        const { checkAllWorkflows } = await import('../scripts/check-workflows.mjs');
        const { workflows, problems } = checkAllWorkflows();
        if (workflows.length === 0) throw new Error('no workflows were found');
        if (problems.length) throw new Error(problems.join(' | '));
    },
});

tests.push({
    name: 'the workflow checker catches a step that points at nothing',
    run: async () => {
        const { checkWorkflow } = await import('../scripts/check-workflows.mjs');
        const scripts = new Set(['build', 'typecheck']);
        const projectRoot = mkdtempSync(path.join(os.tmpdir(), 'wf-'));
        mkdirSync(path.join(projectRoot, '.github'), { recursive: true });
        writeFileSync(path.join(projectRoot, '.nvmrc'), '22');
        writeFileSync(path.join(projectRoot, 'package-lock.json'), '{}');

        const doc = {
            jobs: {
                validate: {
                    'runs-on': 'ubuntu-latest',
                    steps: [
                        { name: 'Checkout', uses: 'actions/checkout@v4' },
                        { name: 'Install', run: 'npm ci' },
                        { name: 'Missing script', run: 'npm run lint' },
                        { name: 'Missing file', run: 'node scripts/gone.mjs' },
                        { name: 'Unpinned', uses: 'actions/setup-node' },
                        { name: 'Tsx', run: 'npx tsx src/main.ts' },
                    ],
                },
                broken: { name: 'no runner', steps: [{ name: 'x', run: 'npm run build' }] },
                empty: { 'runs-on': 'ubuntu-latest', steps: [] },
            },
        };
        const problems = checkWorkflow('test.yml', doc, { scripts, projectRoot });
        const text = problems.join('\n');
        for (const expected of ['npm run lint', 'scripts/gone.mjs', 'not pinned', 'tsx', 'has no runs-on', 'has no steps']) {
            if (!text.includes(expected)) throw new Error('the checker missed ' + expected + ' in:\n' + text);
        }
        if (checkWorkflow('empty.yml', {}, { scripts, projectRoot }).length === 0) {
            throw new Error('a workflow with no jobs passed');
        }
    },
});

tests.push({
    name: 'migrations are gated on a real PostgreSQL, and applying twice is a no-op',
    run: async () => {
        const yaml = (await import('js-yaml')).default;
        const doc = yaml.load(readFileSync('.github/workflows/ci.yml', 'utf8'));
        const job = doc.jobs.migration;
        if (!job) throw new Error('there is no migration job');
        const image = job.services?.postgres?.image ?? '';
        if (!/^postgres:1[0-9]/.test(image)) throw new Error('the migration job does not use a versioned PostgreSQL image: ' + image);
        const runs = job.steps.map((s) => s.run ?? '').join('\n');
        if (!/node dist\/db\/migrate\.js/.test(runs)) throw new Error('the migration job never applies migrations');
        if (!/migrate\.js --check/.test(runs)) throw new Error('the migration job never checks for pending migrations');
        const applies = job.steps.filter((s) => /migrate\.js$/.test(s.run ?? ''));
        if (applies.length < 2) throw new Error('migrations are applied only once, so re-application is untested');
        if (!/node tests\/run\.mjs/.test(runs)) throw new Error('the database-backed suite does not run');
        for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) {
            if (!(key in (job.env ?? {}))) throw new Error('the migration job does not set ' + key);
        }
    },
});

tests.push({
    name: 'live suites are opt-in and never pretend to have run',
    run: async () => {
        const yaml = (await import('js-yaml')).default;
        const doc = yaml.load(readFileSync('.github/workflows/ci.yml', 'utf8'));
        const live = doc.jobs.live;
        if (!live) throw new Error('there is no live job');
        if (!/workflow_dispatch/.test(live.if ?? '')) throw new Error('the live job can run on a push: ' + live.if);
        if (!/inputs\.live/.test(live.if ?? '')) throw new Error('the live job does not check the opt-in input');
        const dispatch = doc.on.workflow_dispatch.inputs;
        if (!dispatch.live || dispatch.live.type !== 'boolean' || dispatch.live.default !== false) {
            throw new Error('the live input is not an opt-in boolean defaulting to false');
        }
        const step = live.steps.find((s) => /tests\/run\.mjs --live/.test(s.run ?? ''));
        if (!step) throw new Error('the live job never runs the live suites');
        if (step.env?.RUN_LIVE_TESTS !== '1') throw new Error('the live step does not set RUN_LIVE_TESTS=1');
    },
});

tests.push({
    name: 'the default suite stays offline and the CI gate checks the workflow itself',
    run: async () => {
        const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
        if (!pkg.scripts['ci:check']) throw new Error('there is no ci:check script');
        const yaml = (await import('js-yaml')).default;
        const doc = yaml.load(readFileSync('.github/workflows/ci.yml', 'utf8'));
        const validate = doc.jobs.validate.steps.map((s) => s.run ?? '').join('\n');
        if (!/npm run ci:check/.test(validate)) throw new Error('the validate job does not check the workflows');
        if (!/npm test/.test(validate)) throw new Error('the validate job does not run the suite');

        const { readdirSync } = await import('node:fs');
        const liveSpecs = readdirSync('tests').filter((f) => f.endsWith('.live.spec.js'));
        for (const spec of liveSpecs) {
            if (doc.jobs.validate.steps.some((s) => (s.run ?? '').includes(spec))) {
                throw new Error('a live spec runs in the offline gate: ' + spec);
            }
        }
    },
});

export default tests;
