import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tests = [];
const snapshotAt = '2024-02-29T10:35:00.000Z';
const flushedAt = '2024-02-29T10:36:01.000Z';
const historical = { snapshotAt, flushedAt, requestsStarted: 10, requestsSucceeded: 10, requestsFailed: 0 };

function withVolume(run) {
    const volume = mkdtempSync(join(tmpdir(), 'crawl-health-evidence-'));
    try {
        return run(join(volume, 'metrics-snapshot.json'), volume);
    } finally {
        rmSync(volume, { force: true, recursive: true });
    }
}

function probe(storage, runDataCheck = true) {
    const env = { ...process.env, CRAWLEE_STORAGE_DIR: storage, CRAWL_JOB_HEALTHCHECK_DATA: runDataCheck ? '1' : '0' };
    for (const key of Object.keys(env)) {
        if (key.startsWith('HEALTH_')) delete env[key]; // repeatable thresholds
    }
    const result = spawnSync(process.execPath, ['dist/healthcheck.js'], { encoding: 'utf8', env });
    assert.ifError(result.error);
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, report.exitCode);
    assert.equal(report.checks[0]?.name, 'installation');
    return { code: result.status, crawl: report.checks.find((check) => check.name === 'last_crawl') };
}

tests.push({
    name: 'invalid persisted metrics are never returned as a measurement',
    run: async () => {
        const { loadMetricsSnapshot } = await import('../dist/utils/metrics.js');
        withVolume((file) => {
            for (const content of [
                'null',
                '[]',
                '{broken JSON',
                JSON.stringify({ ...historical, snapshotAt: '2024-02-30T00:00:00Z' }),
                JSON.stringify({ ...historical, flushedAt: 'not a timestamp' }),
                JSON.stringify({ ...historical, requestsSucceeded: '10' }),
                JSON.stringify({ ...historical, rateLimitHits: -1 }),
                JSON.stringify({ ...historical, requestsStarted: 1.5 }),
                '{"snapshotAt":"2024-02-29T10:35:00Z","requestsStarted":1e999}',
                JSON.stringify({ ...historical, stageTimings: [] }),
                JSON.stringify({ ...historical, source: 'none' }),
            ]) {
                writeFileSync(file, content);
                assert.equal(loadMetricsSnapshot(file), null, content);
            }
        });
    },
});

tests.push({
    name: 'legacy metrics remain dated while derivatives are rebuilt from counters',
    run: async () => {
        const { loadMetricsSnapshot } = await import('../dist/utils/metrics.js');
        withVolume((file) => {
            writeFileSync(file, JSON.stringify({
                snapshotAt, requestsStarted: 11, requestsSucceeded: 6, requestsFailed: 4,
                requestsInFlight: 772, successRatePct: 100, jobsExtracted: 2, jobsDeduplicated: 2,
                privateMemo: 'not a metric',
            }));
            const snapshot = loadMetricsSnapshot(file);
            assert.equal(snapshot?.source, 'file');
            assert.equal(snapshot.flushedAt, snapshotAt);
            assert.equal(snapshot.uptimeSeconds, null);
            assert.equal(snapshot.successRatePct, 60);
            assert.equal(snapshot.dedupRatioPct, 50);
            assert.equal(snapshot.requestsInFlight, 1);
            assert.match(snapshot.statement, /1 in flight/);
            assert.equal(Object.hasOwn(snapshot, 'privateMemo'), false);
        });
    },
});

tests.push({
    name: 'the last-crawl probe distinguishes a fresh volume from unusable evidence',
    run: () => {
        withVolume((file, volume) => {
            assert.equal(probe(volume, false).crawl?.skipped, true);
            const fresh = probe(volume);
            assert.equal(fresh.code, 0);
            assert.equal(fresh.crawl?.severity, 'unknown');

            writeFileSync(join(volume, 'health-report.json'), '{"private":"marker must not be read"}');
            const reportOnly = probe(volume);
            assert.equal(reportOnly.code, 1);
            assert.equal(reportOnly.crawl?.severity, 'unknown');
            assert.match(reportOnly.crawl.detail, /snapshot is missing/);

            writeFileSync(file, '{"fixture":"snapshot bytes must not appear"');
            const corrupt = probe(volume);
            assert.equal(corrupt.code, 1);
            assert.equal(corrupt.crawl?.severity, 'unknown');
            assert.match(corrupt.crawl.detail, /invalid/);
            assert.doesNotMatch(corrupt.crawl.detail, /must not appear|marker must not be read/);
        });
        withVolume((file, volume) => {
            mkdirSync(file); // an unreadable snapshot, independent of platform chmod
            const unusable = probe(volume);
            assert.equal(unusable.code, 1);
            assert.match(unusable.crawl?.detail ?? '', /unreadable/);
        });
    },
});

tests.push({
    name: 'valid snapshots retain their healthy, warning and critical exits',
    run: () => {
        withVolume((file, volume) => {
            for (const [succeeded, code, severity] of [[10, 0, 'healthy'], [6, 0, 'degraded'], [3, 1, 'critical']]) {
                writeFileSync(file, JSON.stringify({ ...historical, requestsSucceeded: succeeded, requestsFailed: 10 - succeeded }));
                const result = probe(volume);
                assert.equal(result.code, code);
                assert.equal(result.crawl?.severity, severity);
                assert.ok(result.crawl.detail.includes(flushedAt));
            }
        });
    },
});


tests.push({
    name: 'stored low request coverage cannot be a successful last-crawl verdict',
    run: async () => {
        const { getHealthStatus } = await import('../dist/utils/healthCheck.js');
        withVolume((file, volume) => {
            // An old producer omitted completed counts; a new producer can record
            // explicit zeros. Neither permits a verdict.
            for (const counters of [
                { requestsStarted: 21 },
                { requestsStarted: 0, requestsSucceeded: 0, requestsFailed: 0 },
                { requestsStarted: 1, requestsSucceeded: 1, requestsFailed: 0 },
                { requestsStarted: 4, requestsSucceeded: 4, requestsFailed: 0 },
            ]) {
                writeFileSync(file, JSON.stringify({ snapshotAt, ...counters }));
                const health = getHealthStatus(file);
                assert.equal(health.dataSource, 'file');
                assert.equal(health.severity, 'degraded');
                assert.equal(health.checks.find((check) => check.name === 'success_rate')?.passed, false);
                const result = probe(volume);
                assert.equal(result.code, 1);
                assert.equal(result.crawl?.severity, 'unknown');
                assert.match(result.crawl.detail, /unknown|Insufficient data/);
                assert.doesNotMatch(result.crawl.detail, /Crawler healthy/);
            }

            // Five completed requests and no jobs is measured, not "no crawl".
            writeFileSync(file, JSON.stringify({
                snapshotAt, requestsStarted: 5, requestsSucceeded: 5, requestsFailed: 0, jobsExtracted: 0,
            }));
            const empty = probe(volume);
            assert.equal(empty.code, 0);
            assert.equal(empty.crawl?.severity, 'healthy');
            assert.match(empty.crawl.detail, /0 jobs extracted/);

            // A genuinely measured warning/critical signal still appears.
            for (const [rateLimitHits, severity] of [[12, 'degraded'], [31, 'critical']]) {
                writeFileSync(file, JSON.stringify({ snapshotAt, requestsStarted: 4, requestsSucceeded: 4, rateLimitHits }));
                const result = probe(volume);
                assert.equal(result.code, 1);
                assert.equal(result.crawl?.severity, severity);
                assert.match(result.crawl.detail, /rate-limit hits/);
            }
        });
    },
});

export default tests;
