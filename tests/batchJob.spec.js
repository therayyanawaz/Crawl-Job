/** W32 — the batch workflow is resumable and never fakes completion. */

const tests = [];
const fs = (name) => import('node:fs/promises');

const input = [
    'url\ttitle\tcompany',
    'https://jobs.example.com/a\tBackend Engineer\tAcme',
    'https://jobs.example.com/b\tData Analyst\tGlobex',
    'https://jobs.example.com/c\tQA\tInitech',
].join('\n');

tests.push({
    name: 'the input TSV is parsed once, deduplicated, and header rows ignored',
    run: async () => {
        const { parseBatchInput } = await import('../dist/utils/batchJob.js');
        const entries = parseBatchInput(input + '\n' + input.split('\n')[1]);
        if (entries.length !== 3) throw new Error('entries=' + entries.length);
        if (entries[0].title !== 'Backend Engineer') throw new Error(JSON.stringify(entries[0]));
        if (parseBatchInput('not a url').length !== 0) throw new Error('accepted a non-URL line');
    },
});

tests.push({
    name: 'state survives a save/load cycle byte for byte',
    run: async () => {
        const os = await import('node:os');
        const path = await import('node:path');
        const fsn = await import('node:fs');
        const batch = await import('../dist/utils/batchJob.js');
        const dir = fsn.mkdtempSync(path.join(os.tmpdir(), 'crawljob-batch-'));
        const file = path.join(dir, 'state.tsv');
        const state = batch.newState(batch.parseBatchInput(input));
        state.entries[1].status = 'failed';
        state.entries[1].lastError = 'HTTP 500\twith a tab';
        state.entries[1].attempts = 2;
        batch.saveState(file, state);
        const loaded = batch.loadState(file);
        if (!loaded || loaded.entries.length !== 3) throw new Error('state not reloaded');
        if (loaded.entries[1].status !== 'failed') throw new Error('status lost');
        if (loaded.entries[1].attempts !== 2) throw new Error('attempts lost');
        if (loaded.entries[1].lastError !== 'HTTP 500 with a tab') throw new Error('error text mangled: ' + loaded.entries[1].lastError);
        if (fsn.readdirSync(dir).some((f) => f.endsWith('.tmp'))) throw new Error('temp file left behind');
        fsn.rmSync(dir, { recursive: true, force: true });
    },
});

tests.push({
    name: 'a crashed run leaves "processing" behind and the next run resumes it',
    run: async () => {
        const batch = await import('../dist/utils/batchJob.js');
        const crashed = batch.serializeState({
            version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:05.000Z',
            entries: [{ id: 'a', url: 'https://jobs.example.com/a', title: 'A', company: 'Acme', status: 'processing', attempts: 1 }],
        });
        const state = batch.parseState(crashed);
        if (state.entries[0].status !== 'pending') throw new Error('stranded entry stayed processing: ' + state.entries[0].status);
        const plan = batch.planBatch(state);
        if (plan.todo.length !== 1) throw new Error('resume plan is empty');
    },
});

tests.push({
    name: 'runBatchPlan resumes from a persisted partial run and writes after every transition',
    run: async () => {
        const batch = await import('../dist/utils/batchJob.js');
        const state = batch.newState(batch.parseBatchInput(input));
        // Pretend entry A already completed in a previous run.
        state.entries[0].status = 'completed';
        state.entries[0].score = 4;
        const plan = batch.planBatch(state);
        if (plan.todo.length !== 2) throw new Error('todo=' + plan.todo.length);
        const writes = [];
        const evaluated = [];
        const result = await batch.runBatchPlan(state, plan, {
            fetchDescription: async (e) => 'x'.repeat(80) + e.url,
            evaluate: async (e) => { evaluated.push(e.url); return { score: 3.5, reportFile: 'reports/x.md' }; },
            persist: (snapshot) => writes.push(snapshot.entries.map((x) => x.status).join(',')),
        });
        if (evaluated.length !== 2) throw new Error('reprocessed a completed entry: ' + evaluated.join(','));
        if (result.completed !== 2 || result.failed !== 0 || result.remaining !== 0) throw new Error(JSON.stringify(result));
        // Two entries × (mark processing + record outcome) — each awaited before the next step.
        if (writes.length !== 4) throw new Error('state not persisted per transition: ' + writes.join(' | '));
        if (state.entries.some((e) => e.status !== 'completed')) throw new Error(JSON.stringify(state.entries.map((e) => e.status)));
        if (state.entries[1].score !== 3.5) throw new Error('score not recorded');
    },
});

tests.push({
    name: 'failed entries keep their reason and are not silently completed',
    run: async () => {
        const batch = await import('../dist/utils/batchJob.js');
        const state = batch.newState(batch.parseBatchInput(input));
        const result = await batch.runBatchPlan(state, batch.planBatch(state), {
            fetchDescription: async () => { throw new Error('fetch failed: HTTP 404'); },
            evaluate: async () => ({ score: 0, reportFile: null }),
            persist: () => {},
        });
        if (result.failed !== 3) throw new Error('failed=' + result.failed);
        if (result.completed !== 0) throw new Error('a failed batch reported completions');
        if (!state.entries[0].lastError.includes('HTTP 404')) throw new Error('failure reason lost');
    },
});

tests.push({
    name: 'a missing key or spent budget stops the batch without burning retries',
    run: async () => {
        const batch = await import('../dist/utils/batchJob.js');
        const state = batch.newState(batch.parseBatchInput(input));
        const result = await batch.runBatchPlan(state, batch.planBatch(state), {
            fetchDescription: async () => 'x'.repeat(80),
            evaluate: async () => { throw new Error('LLM_API_KEY is not configured'); },
            persist: () => {},
        });
        if (!result.stoppedEarly) throw new Error('refusal did not stop the batch');
        if (state.entries.some((e) => e.attempts > 0)) throw new Error('a refusal consumed attempts');
        if (state.entries.some((e) => e.status === 'failed')) throw new Error('a refusal was blamed on the entry');
        if (state.entries.filter((e) => e.status === 'pending').length !== 3) throw new Error('entries not left pending');
    },
});

tests.push({
    name: 'the runner has no placeholder success path left',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/batchRunner.ts', 'utf8');
        if (/BatchNotImplementedError/.test(source)) throw new Error('placeholder refusal still present');
        if (!/runBatchPlan\(/.test(source)) throw new Error('runner does not run the pipeline');
        if (!/evaluateJobDescription\(/.test(source)) throw new Error('runner never evaluates');
        if (!/persist: \(current\) => saveState\(stateFile, current\)/.test(source)) throw new Error('runner never persists');
        if (!/saveState\(stateFile, state\)/.test(source)) throw new Error('runner never seeds the state file');
    },
});

export default tests;
