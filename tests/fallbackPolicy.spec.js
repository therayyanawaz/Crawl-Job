/** W23 — API-first execution with exactly one fallback policy. */
import { readFileSync } from 'node:fs';

const tests = [];

tests.push({
    name: 'a successful but small collection does not launch the browser',
    run: async () => {
        const { decideHeadlessLaunch } = await import('../dist/utils/headlessDecision.js');
        const decision = decideHeadlessLaunch({ collected: 3, threshold: 25, sourcesFailed: 0 });
        if (decision.shouldLaunch) throw new Error('browser launched despite a clean collection');
        if (!decision.reason.startsWith('api-first')) throw new Error(decision.reason);
    },
});

tests.push({
    name: 'nothing collected launches the browser',
    run: async () => {
        const { decideHeadlessLaunch } = await import('../dist/utils/headlessDecision.js');
        const decision = decideHeadlessLaunch({ collected: 0, threshold: 25, sourcesFailed: 0 });
        if (!decision.shouldLaunch) throw new Error('no fallback after an empty collection');
        if (decision.reason !== 'no-api-jobs-collected') throw new Error(decision.reason);
    },
});

tests.push({
    name: 'a failed source below the threshold triggers the fallback and says why',
    run: async () => {
        const { decideHeadlessLaunch } = await import('../dist/utils/headlessDecision.js');
        const decision = decideHeadlessLaunch({ collected: 4, threshold: 25, sourcesFailed: 2 });
        if (!decision.shouldLaunch) throw new Error('partial coverage was treated as complete');
        if (!decision.partialCollection) throw new Error('partialCollection not set');
        if (!/2 source\(s\) failed/.test(decision.reason)) throw new Error(decision.reason);
    },
});

tests.push({
    name: 'the threshold, once reached, always wins',
    run: async () => {
        const { decideHeadlessLaunch } = await import('../dist/utils/headlessDecision.js');
        const decision = decideHeadlessLaunch({ collected: 25, threshold: 25, sourcesFailed: 9 });
        if (decision.shouldLaunch) throw new Error('launched despite reaching the threshold');
    },
});

tests.push({
    name: 'an operator override is the only forced path',
    run: async () => {
        const { decideHeadlessLaunch } = await import('../dist/utils/headlessDecision.js');
        const decision = decideHeadlessLaunch({ collected: 99, threshold: 25, force: true });
        if (!decision.shouldLaunch) throw new Error('force ignored');
        if (decision.reason !== 'forced-by-operator') throw new Error(decision.reason);
    },
});

tests.push({
    name: 'the legacy numeric call keeps its documented shape',
    run: async () => {
        const { decideHeadlessLaunch } = await import('../dist/utils/headlessDecision.js');
        const decision = decideHeadlessLaunch(30, 25);
        if (decision.shouldLaunch) throw new Error('legacy threshold ignored');
        if (decision.threshold !== 25) throw new Error('threshold=' + decision.threshold);
    },
});

tests.push({
    name: 'the orchestrator has one threshold, not a hidden maximum',
    run: async () => {
        const source = readFileSync('src/orchestrator.ts', 'utf8');
        if (/Math\.max\(\s*MIN_JOBS_BEFORE_HEADLESS/.test(source)) {
            throw new Error('a second threshold still overrides the operator setting');
        }
        if (!/force:[^,\n]*process\.env\.HEADLESS_ALWAYS\s*===\s*'1'/.test(source)) {
            throw new Error('HEADLESS_ALWAYS override is not wired');
        }
    },
});

export default tests;
