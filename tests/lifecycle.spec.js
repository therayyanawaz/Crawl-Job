/**
 * W12 — shutdown runs once, in order, and always exits.
 */

const tests = [];

tests.push({
    name: 'steps run in order and exit only after the last one',
    run: async () => {
        const { createLifecycle } = await import('../dist/utils/lifecycle.js');
        const order = [];
        let exited = null;
        const lc = createLifecycle({
            steps: [
                { name: 'a', run: () => { order.push('a'); } },
                { name: 'b', run: async () => { order.push('b'); } },
            ],
            exit: (code) => { exited = code; order.push('exit'); },
        });
        const report = await lc.shutdown('SIGINT');
        if (order.join(',') !== 'a,b,exit') throw new Error(order.join(','));
        if (exited !== 130) throw new Error('exit=' + exited);
        if (report.exitCode !== 130) throw new Error('report exit=' + report.exitCode);
        if (report.completed.length !== 2) throw new Error('completed=' + report.completed.length);
    },
});

tests.push({
    name: 'a second shutdown joins the first instead of re-running steps',
    run: async () => {
        const { createLifecycle } = await import('../dist/utils/lifecycle.js');
        let runs = 0;
        const exits = [];
        const lc = createLifecycle({
            steps: [{ name: 'slow', run: async () => { runs++; await new Promise((r) => setTimeout(r, 25)); } }],
            exit: (code) => exits.push(code),
        });
        const first = lc.shutdown('SIGTERM');
        const second = lc.shutdown('SIGINT');
        await Promise.all([first, second]);
        if (runs !== 1) throw new Error('steps ran ' + runs + ' times');
        if (exits.length !== 1) throw new Error('exited ' + exits.length + ' times');
        if (exits[0] !== 143) throw new Error('exit=' + exits[0]);
    },
});

tests.push({
    name: 'a failing step is recorded and the remaining steps still run',
    run: async () => {
        const { createLifecycle } = await import('../dist/utils/lifecycle.js');
        const ran = [];
        const lc = createLifecycle({
            steps: [
                { name: 'boom', run: () => { throw new Error('pool closed'); } },
                { name: 'after', run: () => { ran.push('after'); } },
            ],
            exit: () => {},
        });
        const report = await lc.shutdown('fatal');
        if (ran.length !== 1) throw new Error('later step skipped');
        if (report.failed.length !== 1 || report.failed[0].step !== 'boom') throw new Error(JSON.stringify(report.failed));
        if (report.exitCode !== 1) throw new Error('fatal exit=' + report.exitCode);
    },
});

tests.push({
    name: 'a hung step is abandoned and the shutdown still exits',
    run: async () => {
        const { createLifecycle } = await import('../dist/utils/lifecycle.js');
        let exited = null;
        const lc = createLifecycle({
            timeoutMs: 60,
            steps: [
                { name: 'hang', run: () => new Promise(() => {}), timeoutMs: 20 },
                { name: 'next', run: () => {} },
            ],
            exit: (code) => { exited = code; },
        });
        const report = await lc.shutdown('deadline');
        if (exited === null) throw new Error('never exited');
        if (!report.timedOut.includes('hang')) throw new Error('timeout not recorded: ' + JSON.stringify(report));
        if (!report.forced) throw new Error('forced not set');
        if (!report.completed.includes('next')) throw new Error('later step did not run');
        if (report.exitCode !== 4) throw new Error('deadline exit=' + report.exitCode);
    },
});

tests.push({
    name: 'exit codes distinguish signals, deadline, fatal and completion',
    run: async () => {
        const { EXIT_CODES } = await import('../dist/utils/lifecycle.js');
        const expected = { SIGINT: 130, SIGTERM: 143, deadline: 4, fatal: 1, completed: 0, manual: 0 };
        for (const [reason, code] of Object.entries(expected)) {
            if (EXIT_CODES[reason] !== code) throw new Error(reason + '=' + EXIT_CODES[reason]);
        }
    },
});

export default tests;
