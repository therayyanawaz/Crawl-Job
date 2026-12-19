#!/usr/bin/env node
/**
 * W44 — measure the real local pipeline stages, not a canned profile.
 *
 * Every stage below runs the shipped code against generated input: nothing is
 * simulated and nothing touches the network, so the numbers are real wall-clock
 * timings for this machine. They are not throughput figures for a live crawl
 * (that needs real pages and providers); the baseline records that limit.
 *
 * Usage:
 *   node scripts/measure-performance.mjs             # measure and evaluate
 *   node scripts/measure-performance.mjs --update    # also rewrite the baseline
 *   node scripts/measure-performance.mjs --json
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = path.join(ROOT, 'docs', 'performance-baseline.json');
const HISTORY_PATH = path.join(ROOT, 'docs', 'performance-history.jsonl');
const ITERATIONS = Number(process.env.PERF_ITERATIONS ?? 300);
const WORKLOAD_KIND = 'generated-local-pipeline-v1';

const load = (rel) => import(pathToFileURL(path.join(ROOT, 'dist', rel)).href);

function timeMs(fn) {
    const started = process.hrtime.bigint();
    fn();
    return Number(process.hrtime.bigint() - started) / 1e6;
}

async function measure() {
    // The dedup store and metrics write into the storage root, so this run is
    // pointed at a scratch directory and cannot disturb real state.
    const scratch = mkdtempSync(path.join(os.tmpdir(), 'perf-'));
    process.env.CRAWL_JOB_TRACKER_DIR = scratch;
    process.env.CRAWLEE_STORAGE_DIR = path.join(scratch, 'storage');

    const { buildIdentity } = await load('domain/identity.js');
    const dedup = await load('utils/dedupStore.js');
    const metrics = await load('utils/metrics.js');
    const { validateReportMarkdown } = await load('utils/artifactValidation.js');

    const jobs = Array.from({ length: ITERATIONS }, (_, i) => ({
        source: 'measure',
        sourceJobId: 'job-' + i,
        url: 'https://example.test/jobs/' + i,
        title: 'Senior Engineer ' + i,
        company: 'Company ' + (i % 17),
        location: 'Remote',
    }));

    const identityMs = [];
    const identities = [];
    for (const job of jobs) identityMs.push(timeMs(() => identities.push(buildIdentity(job))));

    dedup.initDedupStore();
    const markMs = [];
    for (const identity of identities) markMs.push(timeMs(() => dedup.markJobAsSeen(identity)));
    dedup.flushDedupStore();
    const lookupMs = [];
    for (const identity of identities) lookupMs.push(timeMs(() => dedup.checkDuplicate(identity)));
    dedup.closeDedupStore();

    const report = [
        '# Evaluation: Example - Senior Engineer',
        '',
        '**Score:** 3.5/5',
        '**PDF:** pending',
        '',
        '---',
        ...Array.from({ length: 200 }, (_, i) => '- Requirement ' + i + ': evidence quoted from the posting.'),
    ].join('\n');
    const validateMs = [];
    for (let i = 0; i < 50; i++) validateMs.push(timeMs(() => validateReportMarkdown(report, { score: 3.5 })));

    // Real counters, recorded through the same API a crawl uses.
    metrics.initMetrics();
    for (let i = 0; i < ITERATIONS; i++) {
        metrics.recordRequestStarted();
        if (i % 10 === 0) metrics.recordRequestFailed();
        else metrics.recordRequestSuccess(40 + (i % 37));
        metrics.recordJobExtracted();
        if (i % 4 === 0) metrics.recordJobDeduplicated();
    }
    const snapshot = metrics.getMetricsSnapshot();
    metrics.closeMetrics();

    rmSync(scratch, { recursive: true, force: true });

    const stage = (samples) => {
        const sorted = [...samples].sort((a, b) => a - b);
        const at = (f) => Math.round(sorted[Math.max(0, Math.ceil(sorted.length * f) - 1)] * 1000) / 1000;
        return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: Math.round(sorted[sorted.length - 1] * 1000) / 1000 };
    };

    return {
        generatedAt: new Date().toISOString(),
        iterations: ITERATIONS,
        kpi: {
            successRatePct: snapshot.successRatePct,
            dedupRatioPct: snapshot.dedupRatioPct,
            identityP95Ms: stage(identityMs).p95Ms,
            dedupLookupP95Ms: stage(lookupMs).p95Ms,
            dedupMarkP95Ms: stage(markMs).p95Ms,
            reportValidationP95Ms: stage(validateMs).p95Ms,
        },
        stages: {
            identity: stage(identityMs),
            dedupMark: stage(markMs),
            dedupLookup: stage(lookupMs),
            reportValidation: stage(validateMs),
        },
    };
}

async function main() {
    const asJson = process.argv.includes('--json');
    const update = process.argv.includes('--update');
    if (!Number.isSafeInteger(ITERATIONS) || ITERATIONS <= 0) {
        throw new Error('PERF_ITERATIONS must be a positive integer');
    }
    const shared = await load('utils/performanceBudget.js');

    const result = await measure();
    const previous = shared.loadBaseline(BASELINE_PATH);

    const observations = {
        successRatePct: { values: [result.kpi.successRatePct].filter((v) => typeof v === 'number'), direction: 'higher_is_better', source: 'measured run' },
        identityP95Ms: { values: [result.kpi.identityP95Ms], direction: 'lower_is_better', source: 'measured stage' },
        dedupLookupP95Ms: { values: [result.kpi.dedupLookupP95Ms], direction: 'lower_is_better', source: 'measured stage' },
        dedupMarkP95Ms: { values: [result.kpi.dedupMarkP95Ms], direction: 'lower_is_better', source: 'measured stage' },
        reportValidationP95Ms: { values: [result.kpi.reportValidationP95Ms], direction: 'lower_is_better', source: 'measured stage' },
    };

    const context = {
        environment: shared.environmentNote(),
        workload: { kind: WORKLOAD_KIND, iterations: result.iterations },
    };
    const metrics = Object.fromEntries(Object.entries(observations).map(([metric, group]) => [metric, group.direction]));
    const { comparison, budgets, verdicts } = shared.compareMeasuredBudgets(result.kpi, metrics, previous, context);
    const nextBaselineBudgets = update ? shared.deriveBudgets(observations) : undefined;

    if (nextBaselineBudgets) {
        shared.saveBaseline(BASELINE_PATH, {
            version: 1,
            generatedAt: result.generatedAt,
            // The stages are real code on real input; what is not real is a live
            // crawl with network, providers and thousands of pages. Say so.
            provenance: 'measured',
            ...context,
            budgets: nextBaselineBudgets,
            refresh: 'node scripts/measure-performance.mjs --update (rebuild first: npm run build)',
        });
        mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
        appendFileSync(HISTORY_PATH, JSON.stringify({ ...result, previousBaselineAt: previous?.generatedAt ?? null }) + '\n', 'utf-8');
    }

    if (asJson) {
        console.log(JSON.stringify({ result, budgets, verdicts, comparison, nextBaselineBudgets }, null, 2));
        return;
    }
    console.log('Measured ' + result.iterations + ' iterations on ' + process.platform + '-' + process.arch + ', ' + process.version);
    console.log('');
    console.log('Stage                     p50 ms    p95 ms    max ms');
    console.log('------------------------  --------  --------  --------');
    for (const [name, s] of Object.entries(result.stages)) {
        console.log(name.padEnd(24) + '  ' + String(s.p50Ms).padStart(8) + '  ' + String(s.p95Ms).padStart(8) + '  ' + String(s.maxMs).padStart(8));
    }
    console.log('');
    console.log(comparison.status === 'compared'
        ? 'Compared with measured baseline from ' + comparison.baselineGeneratedAt
        : 'No comparable measured baseline: ' + comparison.reason);
    for (const v of verdicts) {
        console.log('  ' + v.status.padEnd(7) + ' ' + v.metric.padEnd(22) + ' ' + String(v.value).padStart(8) + '  - ' + v.note);
    }
    const counts = shared.summariseVerdicts(verdicts);
    console.log('');
    const summary = counts.ok + ' ok, ' + counts.warn + ' warn, ' + counts.breach + ' breach, ' + counts.unknown + ' unknown';
    console.log(update
        ? 'Baseline written to ' + path.relative(ROOT, BASELINE_PATH) + ' (' + summary + ')'
        : 'Baseline not updated; ' + summary);
    if (existsSync(HISTORY_PATH)) {
        const lines = readFileSync(HISTORY_PATH, 'utf-8').trim().split('\n').filter(Boolean).length;
        console.log(lines + ' measurement(s) recorded in ' + path.relative(ROOT, HISTORY_PATH));
    }
}

await main();
