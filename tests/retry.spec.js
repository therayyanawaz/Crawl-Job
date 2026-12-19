/**
 * W11 — retries are bounded and deadlines are absolute.
 */

const tests = [];
const noSleep = async () => {};

tests.push({
    name: 'a retryable result is retried until it succeeds',
    run: async () => {
        const { retryBounded } = await import('../dist/utils/retry.js');
        let calls = 0;
        const result = await retryBounded(async () => (++calls < 3 ? 'fail' : 'ok'), {
            attempts: 5,
            shouldRetry: (v) => v === 'fail',
            sleep: noSleep,
        });
        if (result.value !== 'ok') throw new Error('value=' + result.value);
        if (result.attempts !== 3) throw new Error('attempts=' + result.attempts);
        if (result.exhausted) throw new Error('reported exhausted after success');
    },
});

tests.push({
    name: 'the attempt ceiling is respected and reported',
    run: async () => {
        const { retryBounded } = await import('../dist/utils/retry.js');
        let calls = 0;
        const result = await retryBounded(async () => { calls++; return 'fail'; }, {
            attempts: 3,
            shouldRetry: () => true,
            sleep: noSleep,
        });
        if (calls !== 3) throw new Error('calls=' + calls);
        if (!result.exhausted) throw new Error('budget exhaustion not reported');
    },
});

tests.push({
    name: 'a permanent failure is not retried',
    run: async () => {
        const { retryBounded } = await import('../dist/utils/retry.js');
        let calls = 0;
        const result = await retryBounded(async () => { calls++; return 'permanent'; }, {
            attempts: 5,
            shouldRetry: (v) => v === 'retryable',
            sleep: noSleep,
        });
        if (calls !== 1) throw new Error('retried a permanent failure ' + calls + ' times');
        if (result.exhausted) throw new Error('permanent failure reported as exhausted');
    },
});

tests.push({
    name: 'a passed deadline stops the loop before another attempt',
    run: async () => {
        const { retryBounded } = await import('../dist/utils/retry.js');
        let calls = 0;
        const result = await retryBounded(async () => { calls++; return 'retryable'; }, {
            attempts: 10,
            shouldRetry: () => true,
            deadline: Date.now() - 1,
            sleep: noSleep,
        });
        if (calls !== 1) throw new Error('attempted after the deadline: ' + calls);
        if (!result.exhausted) throw new Error('deadline stop not reported');
    },
});

tests.push({
    name: 'attempts below one still run once',
    run: async () => {
        const { retryBounded } = await import('../dist/utils/retry.js');
        let calls = 0;
        await retryBounded(async () => { calls++; return 'x'; }, { attempts: 0, shouldRetry: () => true, sleep: noSleep });
        if (calls !== 1) throw new Error('calls=' + calls);
    },
});

tests.push({
    name: 'withDeadline rejects a hung operation and leaves fast ones alone',
    run: async () => {
        const { withDeadline } = await import('../dist/utils/retry.js');
        const fast = await withDeadline(Promise.resolve('ok'), 1000);
        if (fast !== 'ok') throw new Error('fast result changed');
        let rejected = false;
        try {
            await withDeadline(new Promise(() => {}), 20, 'hang');
        } catch (err) {
            rejected = true;
            if (err.name !== 'DeadlineExceeded') throw new Error('name=' + err.name);
        }
        if (!rejected) throw new Error('hung operation was not bounded');
    },
});

tests.push({
    name: 'persistWithRetry retries only retryable outcomes and returns the final result',
    run: async () => {
        const { persistWithRetry } = await import('../dist/utils/resilientPersist.js');
        const sequence = [
            { outcome: 'retryable', reason: 'deadlock' },
            { outcome: 'retryable', reason: 'timeout' },
            { outcome: 'inserted', jobId: 7 },
        ];
        let i = 0;
        const out = await persistWithRetry({ url: 'https://e.com/1', title: 't', company: 'c' }, { attempts: 5, sleep: noSleep }, async () => sequence[i++]);
        if (out.result.outcome !== 'inserted') throw new Error('outcome=' + out.result.outcome);
        if (out.attempts !== 3) throw new Error('attempts=' + out.attempts);
    },
});

tests.push({
    name: 'persistWithRetry never retries a permanent refusal',
    run: async () => {
        const { persistWithRetry } = await import('../dist/utils/resilientPersist.js');
        let calls = 0;
        const out = await persistWithRetry({ url: 'https://e.com/2', title: 't', company: 'c' }, { attempts: 5, sleep: noSleep }, async () => { calls++; return { outcome: 'permanent', reason: 'invalid' }; });
        if (calls !== 1) throw new Error('permanent retried ' + calls + ' times');
        if (out.result.outcome !== 'permanent') throw new Error('outcome changed');
    },
});

tests.push({
    name: 'a failed persistence is recorded and replayed, and only survivors remain',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
        process.env.PERSIST_DEAD_LETTER = path.join(dir, 'failures.jsonl');
        const { recordFailure, readFailures, replayFailures } = await import('../dist/utils/persistenceDeadLetter.js');

        const good = { url: 'https://e.com/a', title: 'A', company: 'C' };
        const bad = { url: 'https://e.com/b', title: 'B', company: 'C' };
        recordFailure(good, { outcome: 'retryable', reason: 'timeout' }, 'run-1');
        recordFailure(bad, { outcome: 'permanent', reason: 'invalid' }, 'run-1');
        if (readFailures().length !== 2) throw new Error('not recorded: ' + readFailures().length);

        const summary = await replayFailures({ attempts: 1, sleep: async () => {} }, async (job) =>
            job.url.endsWith('/a')
                ? { outcome: 'inserted', jobId: 1 }
                : { outcome: 'permanent', reason: 'still invalid' },
            async () => ({ check: async () => {}, release: async () => {} })
        );
        if (summary.attempted !== 2 || summary.recovered !== 1 || summary.remaining !== 1) {
            throw new Error(JSON.stringify(summary));
        }
        const left = readFailures();
        if (left.length !== 1 || left[0].job.url !== 'https://e.com/b') throw new Error('wrong survivors: ' + JSON.stringify(left));
        fs.rmSync(dir, { recursive: true, force: true });
        delete process.env.PERSIST_DEAD_LETTER;
    },
});

tests.push({
    name: 'an empty dead letter is a no-op, not an error',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
        process.env.PERSIST_DEAD_LETTER = path.join(dir, 'none.jsonl');
        const { replayFailures } = await import('../dist/utils/persistenceDeadLetter.js');
        const summary = await replayFailures();
        if (summary.attempted !== 0 || summary.remaining !== 0) throw new Error(JSON.stringify(summary));
        fs.rmSync(dir, { recursive: true, force: true });
        delete process.env.PERSIST_DEAD_LETTER;
    },
});

export default tests;
