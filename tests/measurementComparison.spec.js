import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { environmentNote } from '../dist/utils/performanceBudget.js';

const suite = [];
const expectedWorkload = { kind: 'generated-local-pipeline-v1', iterations: 3 };
const timing = { metric: 'reportValidationP95Ms', direction: 'lower_is_better', warn: 1, breach: 2, basis: 'deterministic fixture', samples: 2 };
const prior = {
    version: 1, generatedAt: '2026-12-01T00:00:00.000Z', provenance: 'measured',
    environment: environmentNote(), workload: expectedWorkload,
    budgets: [timing], refresh: 'test fixture',
};

function measurement(baseline, flags = []) {
    const dir = mkdtempSync(join(tmpdir(), 'measure-report-fixture-'));
    try {
        const docs = join(dir, 'docs');
        const scripts = join(dir, 'scripts');
        const baselineFile = join(docs, 'performance-baseline.json');
        const historyFile = join(docs, 'performance-history.jsonl');
        const clock = join(dir, 'clock.mjs');
        mkdirSync(docs);
        mkdirSync(scripts);
        copyFileSync('scripts/measure-performance.mjs', join(scripts, 'measure-performance.mjs'));
        symlinkSync(resolve('dist'), join(dir, 'dist'), 'junction');
        writeFileSync(clock, [
            'let time = 0n;',
            'process.hrtime.bigint = () => (time += 100_000_000n);',
            "globalThis.fetch = () => { throw new Error('No network allowed in measurement test'); };",
        ].join('\n'));
        const originalBaseline = baseline == null ? null : JSON.stringify(baseline, null, 2) + '\n';
        const originalHistory = '{"fixture":"prior measurement"}\n';
        if (originalBaseline !== null) writeFileSync(baselineFile, originalBaseline);
        writeFileSync(historyFile, originalHistory);

        const result = spawnSync(process.execPath, [
            '--import', clock, 'scripts/measure-performance.mjs', '--json', ...flags,
        ], {
            cwd: dir, encoding: 'utf8', timeout: 10_000,
            env: { ...process.env, DOTENV_CONFIG_PATH: devNull, PERF_ITERATIONS: '3' },
        });
        assert.equal(result.status, 0, result.stderr);
        const start = result.stdout.search(/^\{$/m);
        assert.ok(start >= 0, 'expected a JSON measurement after library logs');
        return {
            report: JSON.parse(result.stdout.slice(start)),
            baseline: existsSync(baselineFile) ? readFileSync(baselineFile, 'utf8') : null,
            history: readFileSync(historyFile, 'utf8'),
            originalBaseline,
            originalHistory,
        };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function verdict(report) {
    return report.verdicts.find((item) => item.metric === timing.metric);
}

suite.push({
    name: 'performance CLI flags a deterministic regression using saved thresholds without altering baseline/history',
    run: () => {
        const check = measurement(prior);
        assert.equal(check.report.result.kpi.reportValidationP95Ms, 100);
        assert.equal(verdict(check.report).status, 'breach');
        assert.equal(verdict(check.report).breach, 2);
        assert.equal(check.report.comparison.status, 'compared');
        assert.equal(check.report.comparison.baselineGeneratedAt, prior.generatedAt);
        assert.equal(check.report.nextBaselineBudgets, undefined);
        assert.equal(check.baseline, check.originalBaseline);
        assert.equal(check.history, check.originalHistory);
        assert.equal(check.report.verdicts.find(mark => mark.metric === 'identityP95Ms').status, 'unknown');
    },
});

suite.push({
    name: 'performance CLI marks missing, legacy, synthetic and incompatible references explicitly unknown',
    run: () => {
        for (const baseline of [
            null,
            { ...prior, workload: undefined },
            { ...prior, provenance: 'synthetic' },
            { ...prior, environment: { ...prior.environment, platform: 'different' } },
            { ...prior, workload: { ...expectedWorkload, iterations: 10 } },
        ]) {
            const check = measurement(baseline);
            assert.ok(check.report.verdicts.every(value => value.status === 'unknown'));
            assert.equal(check.report.verdicts.length, 5);
            assert.equal(check.report.comparison.status, 'unavailable');
            assert.ok(check.report.comparison.reason);
            assert.equal(check.baseline, check.originalBaseline);
            assert.equal(check.history, check.originalHistory);
        }
    },
});

suite.push({
    name: 'performance CLI does not grade invalid, reversed, sampleless or duplicate budgets',
    run: () => {
        for (const budgets of [
            [{ ...timing, breach: '2' }],
            [{ ...timing, breach: 0 }],
            [{ ...timing, samples: 0 }],
            [timing, timing],
        ]) {
            const check = measurement({ ...prior, budgets });
            assert.equal(verdict(check.report).status, 'unknown');
            assert.match(verdict(check.report).note, /budget/i);
            assert.equal(check.report.comparison.status, 'unavailable');
        }
    },
});

suite.push({
    name: 'explicit update saves derived future thresholds but reports the result against the prior reference',
    run: () => {
        const check = measurement(prior, ['--update']);
        assert.equal(verdict(check.report).status, 'breach');
        assert.equal(verdict(check.report).breach, 2);
        const written = JSON.parse(check.baseline);
        assert.notEqual(check.baseline, check.originalBaseline);
        assert.ok(check.history.startsWith(check.originalHistory));
        assert.equal(check.history.trimEnd().split('\n').length, 2);
        assert.deepEqual(written.workload, expectedWorkload);
        assert.deepEqual(written.budgets, check.report.nextBaselineBudgets);
        assert.equal(written.budgets.find(item => item.metric === timing.metric).warn, 100);
    },
});

export default suite;
