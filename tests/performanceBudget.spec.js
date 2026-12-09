/** W44 — budgets derived from measurements, and honest when there are none. */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];

tests.push({
    name: 'without measurements every budget is unknown, not invented',
    run: async () => {
        const b = await import('../dist/utils/performanceBudget.js');
        const budgets = b.deriveBudgets({
            jobsPerMinute: { values: [], direction: 'higher_is_better', source: 'nothing yet' },
        });
        if (budgets[0].warn !== null || budgets[0].breach !== null) throw new Error('a budget was invented without data');
        if (!/needs evidence/.test(budgets[0].basis)) throw new Error('the empty budget does not say why');
        const verdict = b.evaluateBudgets({ jobsPerMinute: 12 }, budgets)[0];
        if (verdict.status !== 'unknown') throw new Error('an unbudgeted metric was graded ' + verdict.status);
        const missing = b.evaluateBudgets({}, budgets)[0];
        if (missing.status !== 'unknown') throw new Error('an unreported metric was graded ' + missing.status);
    },
});

tests.push({
    name: 'budgets are the median and the worst run with headroom',
    run: async () => {
        const b = await import('../dist/utils/performanceBudget.js');
        const [budget] = b.deriveBudgets({ jobsPerMinute: { values: [40, 50, 60], direction: 'higher_is_better', source: 'measured run' } });
        if (budget.warn !== 50) throw new Error('warn should be the median 50, got ' + budget.warn);
        if (budget.breach !== 30) throw new Error('breach should be 25% below the worst run (30), got ' + budget.breach);
        if (budget.samples !== 3) throw new Error('the budget does not record how many samples it used');

        const status = (value) => b.evaluateBudgets({ jobsPerMinute: value }, [budget])[0].status;
        if (status(55) !== 'ok') throw new Error('55 jobs/min is within the measured range');
        if (status(45) !== 'warn') throw new Error('45 jobs/min should warn, got ' + status(45));
        if (status(20) !== 'breach') throw new Error('20 jobs/min should breach, got ' + status(20));
    },
});

tests.push({
    name: 'a sub-millisecond budget never becomes zero',
    run: async () => {
        const b = await import('../dist/utils/performanceBudget.js');
        const [budget] = b.deriveBudgets({ identityP95Ms: { values: [0.002], direction: 'lower_is_better', source: 'measured stage' } });
        if (!(budget.breach > 0)) throw new Error('a timing budget rounded to ' + budget.breach + ', so every run breaches');
        const verdict = b.evaluateBudgets({ identityP95Ms: 0.002 }, [budget])[0];
        if (verdict.status === 'breach') throw new Error('a run at the measured value breached its own budget');

        // A percentage keeps its relative meaning: 90% success is not breached by 89%.
        const [rate] = b.deriveBudgets({ successRatePct: { values: [90], direction: 'higher_is_better', source: 'measured run' } });
        if (rate.breach !== 67.5) throw new Error('a 90% success rate produced a breach threshold of ' + rate.breach);
        if (b.evaluateBudgets({ successRatePct: 90 }, [rate])[0].status !== 'ok') throw new Error('90% at a 90% measurement breached');
    },
});

tests.push({
    name: 'the committed baseline is measured, atomic and self-describing',
    run: async () => {
        const b = await import('../dist/utils/performanceBudget.js');
        const file = path.join('docs', 'performance-baseline.json');
        const baseline = b.loadBaseline(file);
        if (!baseline) throw new Error('there is no readable performance baseline');
        if (baseline.provenance !== 'measured') throw new Error('the baseline claims provenance ' + baseline.provenance);
        if (!baseline.refresh) throw new Error('the baseline does not say how to refresh it');
        if (!baseline.environment?.note) throw new Error('the baseline does not describe its environment');
        if (baseline.budgets.length === 0) throw new Error('the baseline has no budgets');
        for (const budget of baseline.budgets) {
            if (!budget.basis) throw new Error(budget.metric + ' has no basis');
            if (budget.samples < 1) throw new Error(budget.metric + ' has no samples');
        }

        const dir = mkdtempSync(path.join(os.tmpdir(), 'baseline-'));
        const target = path.join(dir, 'nested', 'baseline.json');
        b.saveBaseline(target, baseline);
        const reread = b.loadBaseline(target);
        if (!reread || reread.budgets.length !== baseline.budgets.length) throw new Error('a saved baseline could not be read back');

        writeFileSync(target, '{ truncated');
        if (b.loadBaseline(target) !== null) throw new Error('a corrupt baseline was accepted');
    },
});

tests.push({
    name: 'a simulated benchmark can never present itself as real throughput',
    run: async () => {
        const { execFileSync } = await import('node:child_process');
        const { mkdtempSync: mk } = await import('node:fs');
        const out = path.join(mk(path.join(os.tmpdir(), 'bench-')), 'kpi.json');
        execFileSync(process.execPath, ['scripts/benchmark-runner.mjs', '--profile', 'small', '--output', out], { encoding: 'utf8' });
        const artifact = JSON.parse(readFileSync(out, 'utf8'));
        if (artifact.provenance !== 'simulated') throw new Error('the benchmark artifact claims provenance ' + artifact.provenance);
        if (!artifact.budgetComparison) throw new Error('the benchmark is not compared with the measured baseline');
        if (!/indicative only/.test(artifact.budgetComparison.note)) throw new Error('the comparison does not say it is indicative only');
        if (artifact.budgetComparison.baselineProvenance !== 'measured') throw new Error('the comparison does not name the baseline provenance');
    },
});

tests.push({
    name: 'stages are timed by the code that runs them',
    run: async () => {
        const m = await import('../dist/utils/metrics.js');
        m.initMetrics();
        try {
            for (const value of [10, 20, 30, 40]) m.recordStageDuration('fetch', value);
            m.recordStageDuration('fetch', -5);
            m.recordStageDuration('fetch', Number.NaN);
            const snapshot = m.getMetricsSnapshot();
            const fetch = snapshot.stageTimings.fetch;
            if (!fetch) throw new Error('stage timings are not in the snapshot');
            if (fetch.count !== 4) throw new Error('invalid durations were recorded (count=' + fetch.count + ')');
            if (fetch.p50Ms !== 20) throw new Error('p50 should be 20, got ' + fetch.p50Ms);
            if (fetch.maxMs !== 40) throw new Error('max should be 40, got ' + fetch.maxMs);

            // Same module instance: initMetrics must clear the previous run's samples.
            m.initMetrics();
            const fresh = m.getMetricsSnapshot();
            if (fresh.stageTimings.fetch) throw new Error('stage timings leaked between runs');
        } finally {
            m.closeMetrics();
        }
    },
});

export default tests;
