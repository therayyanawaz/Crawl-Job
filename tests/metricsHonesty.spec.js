/** W40 — metrics, health and reports say what was measured, and nothing more. */

import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];

tests.push({
    name: 'nothing measured is reported as unknown, not as 100% successful',
    run: async () => {
        const m = await import('../dist/utils/metrics.js');
        const blank = m.blankSnapshot();
        if (blank.source !== 'none') throw new Error('blank snapshot claims source ' + blank.source);
        if (blank.successRatePct !== null) throw new Error('a run with no requests claims a success rate of ' + blank.successRatePct);
        if (blank.dedupRatioPct !== null) throw new Error('a run with no records claims a dedup ratio');
        if (blank.uptimeSeconds !== null) throw new Error('a run that never started claims an uptime');
        if (!/unknown/.test(blank.statement)) throw new Error('the statement does not admit the figures are unknown: ' + blank.statement);

        const missing = m.loadMetricsSnapshot(path.join(mkdtempSync(path.join(os.tmpdir(), 'no-snap-')), 'absent.json'));
        if (missing !== null) throw new Error('a missing snapshot produced a measurement');
    },
});

tests.push({
    name: 'live counters keep requests in flight out of the success rate',
    run: async () => {
        const m = await import('../dist/utils/metrics.js');
        m.initMetrics();
        for (let i = 0; i < 4; i++) m.recordRequestStarted();
        m.recordRequestSuccess(120);
        m.recordRequestFailed();
        const snap = m.getMetricsSnapshot();
        if (snap.source !== 'live') throw new Error('a running process must report live counters, got ' + snap.source);
        if (snap.requestsInFlight !== 2) throw new Error('expected 2 in flight, got ' + snap.requestsInFlight);
        if (snap.successRatePct !== 50) throw new Error('success rate over completed requests should be 50, got ' + snap.successRatePct);
        if (typeof snap.uptimeSeconds !== 'number') throw new Error('a live crawl must report its uptime');
        m.closeMetrics();
    },
});

tests.push({
    name: 'dedup ratio counts the records dedup rejected',
    run: async () => {
        const m = await import('../dist/utils/metrics.js');
        m.initMetrics();
        for (let i = 0; i < 3; i++) m.recordJobExtracted();
        m.recordJobDeduplicated();
        const snap = m.getMetricsSnapshot();
        // 1 rejected of 4 candidates, not 1 of 3 extracted.
        if (snap.dedupRatioPct !== 25) throw new Error('dedup ratio should be 25%, got ' + snap.dedupRatioPct);
        m.closeMetrics();
    },
});

tests.push({
    name: 'a stored snapshot is re-derived from its counters and never trusted blindly',
    run: async () => {
        const m = await import('../dist/utils/metrics.js');
        const dir = mkdtempSync(path.join(os.tmpdir(), 'snap-'));
        const file = path.join(dir, 'metrics-snapshot.json');
        writeFileSync(file, JSON.stringify({
            snapshotAt: new Date().toISOString(),
            requestsStarted: 10, requestsSucceeded: 6, requestsFailed: 4,
            successRatePct: 100, // a lie from an older writer
            jobsExtracted: 2, jobsDeduplicated: 2, jobsStored: 2,
            dedupRatioPct: 100, crawlStartedAt: Date.now() - 60_000, uptimeSeconds: 60,
        }));
        const snap = m.loadMetricsSnapshot(file);
        if (!snap) throw new Error('a valid snapshot was rejected');
        if (snap.source !== 'file') throw new Error('a stored snapshot must report source file');
        if (snap.successRatePct !== 60) throw new Error('stored 100% was not re-derived from 6/10: ' + snap.successRatePct);
        if (snap.dedupRatioPct !== 50) throw new Error('stored dedup ratio was not re-derived: ' + snap.dedupRatioPct);
        if (snap.uptimeSeconds !== null) throw new Error('a finished crawl must not report a live uptime');
        if (!/min old/.test(snap.statement)) throw new Error('the statement does not say how old the data is: ' + snap.statement);

        writeFileSync(file, '{ not json');
        if (m.loadMetricsSnapshot(file) !== null) throw new Error('invalid JSON was accepted as a measurement');
        writeFileSync(file, JSON.stringify({ hello: 'world' }));
        if (m.loadMetricsSnapshot(file) !== null) throw new Error('a non-snapshot JSON file was accepted');
    },
});

tests.push({
    name: 'health refuses to claim healthy without evidence',
    run: async () => {
        const h = await import('../dist/utils/healthCheck.js');
        const absent = path.join(mkdtempSync(path.join(os.tmpdir(), 'h-')), 'none.json');
        const report = h.getHealthStatus(absent);
        if (report.dataSource !== 'none') throw new Error('health invented a data source: ' + report.dataSource);
        if (report.severity === 'healthy') throw new Error('health claimed healthy with no measurements at all');
        const dataCheck = report.checks.find((c) => c.name === 'metrics_data');
        if (!dataCheck || dataCheck.passed) throw new Error('the missing-data check passed');
        if (!/unknown/.test(dataCheck.reason)) throw new Error('the missing-data check does not say the state is unknown: ' + dataCheck.reason);
        if (/% success rate/.test(report.summary)) throw new Error('the summary states a success rate it cannot know: ' + report.summary);
    },
});

tests.push({
    name: 'the monitor reports the stored crawl rather than an empty process',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/reportGenerator.ts', 'utf8');
        if (!/currentOrStoredSnapshot\(/.test(source)) throw new Error('the monitor reads only live metrics');
        if (/getMetricsSnapshot\(/.test(source)) throw new Error('the monitor still reads live metrics directly');
        if (!/dataStatement/.test(source)) throw new Error('the monitor does not state what its figures cover');
        if (/lastChecked: new Date\(\)\.toISOString\(\)/.test(source)) throw new Error('liveness "last checked" is stamped with the current time');
    },
});

export default tests;
