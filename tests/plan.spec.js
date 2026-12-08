import {
    buildPlan, executePlan, olderThan, prerequisiteSatisfied, crossStoreCheck, InvalidPlanError,
} from '../dist/utils/operationPlan.js';

const tests = [];
const items = [
    { id: 'b.tar.gz', sizeBytes: 20, hash: 'h2' },
    { id: 'a.tar.gz', sizeBytes: 10, hash: 'h1' },
    { id: 'c.tar.gz', sizeBytes: 30, hash: 'h3' },
];

tests.push({
    name: 'preview builds the same ids as apply and executes nothing',
    run: async () => {
        const preview = buildPlan('cleanup', 'preview', 1000, items);
        const apply = buildPlan('cleanup', 'apply', 1000, items);
        if (preview.items.map((i) => i.id).join() !== apply.items.map((i) => i.id).join()) {
            throw new Error('preview and apply select different ids');
        }
        let calls = 0;
        const report = await executePlan(preview, async () => { calls++; });
        if (calls !== 0) throw new Error('preview mutated state');
        if (report.outcomes.every((o) => o.status === 'skipped') !== true) throw new Error('preview outcomes');
        if (report.exitCode !== 0) throw new Error('preview must exit 0');
    },
});

tests.push({
    name: 'apply executes exactly the planned ids in stable order',
    run: async () => {
        const plan = buildPlan('cleanup', 'apply', 1000, items);
        const seen = [];
        const report = await executePlan(plan, async (item) => { seen.push(item.id); });
        if (seen.join() !== 'a.tar.gz,b.tar.gz,c.tar.gz') throw new Error(`order: ${seen.join()}`);
        if (report.outcomes.filter((o) => o.status === 'applied').length !== 3) throw new Error('not all applied');
        if (report.exitCode !== 0) throw new Error('clean run must exit 0');
    },
});

tests.push({
    name: 'a failed item stops destructive successors and reports partial',
    run: async () => {
        const plan = buildPlan('cleanup', 'apply', 1000, items);
        const seen = [];
        const report = await executePlan(plan, async (item) => {
            seen.push(item.id);
            if (item.id === 'a.tar.gz') throw new Error('tar unreadable');
        });
        if (seen.length !== 1) throw new Error(`executed ${seen.length} items after failure`);
        if (!report.partial || report.exitCode === 0) throw new Error('failure must be nonzero');
        const skipped = report.outcomes.filter((o) => o.status === 'skipped').length;
        if (skipped !== 2) throw new Error('successors were not skipped');
    },
});

tests.push({
    name: 'malformed plans are refused before execution',
    run: async () => {
        for (const bad of [NaN, Infinity]) {
            try { buildPlan('cleanup', 'apply', bad, []); throw new Error('accepted cutoff ' + bad); }
            catch (err) { if (!(err instanceof InvalidPlanError)) throw err; }
        }
        try {
            buildPlan('cleanup', 'apply', 1, [{ id: 'x' }, { id: 'x' }]);
            throw new Error('accepted duplicate ids');
        } catch (err) { if (!(err instanceof InvalidPlanError)) throw err; }
    },
});

tests.push({
    name: 'destructive successors require a fully applied prerequisite',
    run: async () => {
        const preview = await executePlan(buildPlan('archive', 'preview', 1, items), async () => {});
        if (prerequisiteSatisfied(preview)) throw new Error('preview satisfied a prerequisite');
        const failed = await executePlan(buildPlan('archive', 'apply', 1, items), async (i) => {
            if (i.id === 'a.tar.gz') throw new Error('boom');
        });
        if (prerequisiteSatisfied(failed)) throw new Error('failed archive satisfied cleanup prerequisite');
        const ok = await executePlan(buildPlan('archive', 'apply', 1, items), async () => {});
        if (!prerequisiteSatisfied(ok)) throw new Error('applied archive must satisfy the prerequisite');
    },
});

tests.push({
    name: 'cross-store checks report count and per-item mismatches',
    run: async () => {
        const local = [{ id: 'a', sizeBytes: 10, hash: 'h1' }, { id: 'b', sizeBytes: 20, hash: 'h2' }, { id: 'd', sizeBytes: 1 }];
        const remote = [{ id: 'a', sizeBytes: 10, hash: 'h1' }, { id: 'b', sizeBytes: 21, hash: 'h2' }, { id: 'c', sizeBytes: 5 }];
        const result = crossStoreCheck(local, remote);
        if (result.localCount !== 3 || result.remoteCount !== 3) throw new Error('counts wrong');
        const reasons = result.mismatches.map((m) => `${m.id}:${m.reason}`).sort().join();
        if (reasons !== 'b:size_mismatch,c:missing_local,d:missing_remote') throw new Error(`mismatches: ${reasons}`);
        const hashOnly = crossStoreCheck([{ id: 'x', hash: 'a' }], [{ id: 'x', hash: 'b' }]);
        if (hashOnly.mismatches[0]?.reason !== 'hash_mismatch') throw new Error('hash mismatch missed');
    },
});

tests.push({
    name: 'the cutoff predicate rejects non-finite times',
    run: async () => {
        if (!olderThan(10, 11)) throw new Error('older item not selected');
        if (olderThan(11, 11)) throw new Error('boundary must be strict');
        if (olderThan(NaN, 11) || olderThan(10, NaN)) throw new Error('NaN selected an item');
    },
});

tests.push({
    name: 'the CLI rejects unknown flags and valueless --days before doing anything',
    run: async () => {
        const { spawnSync } = await import('node:child_process');
        const run = (argv) => spawnSync(process.execPath, ['dist/maintenance.js', ...argv], { encoding: 'utf-8' });

        const typo = run(['cleanup', '--dayz', '5']);
        if (typo.status !== 2) throw new Error(`typo flag exit ${typo.status}`);
        if (!/Unknown flag/.test(typo.stderr)) throw new Error('typo flag not named');

        const missing = run(['cleanup', '--days']);
        if (missing.status !== 2) throw new Error(`missing value exit ${missing.status}`);

        const nan = run(['cleanup', '--days', 'NaN', '--dry-run']);
        if (nan.status !== 2) throw new Error(`NaN days exit ${nan.status}`);
        if (!/finite number/.test(nan.stderr)) throw new Error('NaN not explained');

        const negative = run(['archive', '--days', '-3']);
        if (negative.status !== 2) throw new Error(`negative days exit ${negative.status}`);
    },
});

export default tests;
