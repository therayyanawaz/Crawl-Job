/**
 * W45 — the one health probe the container, the host and the scheduler use.
 *
 * Two questions, deliberately separated:
 *   1. the installation is intact (Node version, built files, dependencies) —
 *      answered by preflight, always asked;
 *   2. the last crawl is healthy — answered from the stored metrics snapshot, and
 *      only asked when CRAWL_JOB_HEALTHCHECK_DATA=1, because on a fresh volume
 *      there is no crawl to judge yet.
 *
 * Exit codes: 0 healthy, 1 unhealthy, 2 installation broken (preflight failed).
 * The report on stdout is machine-readable so a scheduler can log the reason.
 */

import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateHealthSnapshot, hasEnoughCompletedRequests } from './utils/healthCheck.js';
import { readMetricsSnapshot } from './utils/metrics.js';
import { healthReportFile, metricsSnapshotFile } from './utils/statePaths.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface ProbeCheck {
    name: string;
    ok: boolean;
    detail: string;
    severity?: string;
    skipped?: boolean;
}

function preflight(): { ok: boolean; output: string } {
    const result = spawnSync(process.execPath, [path.join(projectRoot, 'dist', 'utils', 'preflight.js')], { encoding: 'utf8' });
    return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

function lastCrawl(): ProbeCheck {
    const name = 'last_crawl';
    const result = readMetricsSnapshot(metricsSnapshotFile());
    if (result.status === 'missing') {
        try {
            lstatSync(healthReportFile());
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return { name, ok: true, severity: 'unknown', detail: 'no crawl recorded yet; nothing to judge' };
            }
        }
        return { name, ok: false, severity: 'unknown', detail: 'crawl history exists or cannot be inspected, but the metrics snapshot is missing' };
    }
    if (result.status === 'unavailable') {
        return { name, ok: false, severity: 'unknown', detail: 'stored metrics snapshot is ' + result.reason + '; last crawl health is unknown' };
    }

    const report = evaluateHealthSnapshot(result.snapshot);
    const prefix = 'Last flushed snapshot (' + result.snapshot.flushedAt + '): ';
    if (!hasEnoughCompletedRequests(result.snapshot) && report.severity !== 'critical') {
        const coverage = report.checks.find((check) => check.name === 'success_rate');
        const warnings = report.checks.filter((check) => !check.passed && check.name !== 'success_rate');
        return {
            name, ok: false, severity: warnings.length > 0 ? 'degraded' : 'unknown',
            detail: prefix + [coverage?.reason ?? 'Insufficient request data to judge the last crawl',
                ...warnings.map((check) => check.reason)].join(' | '),
        };
    }
    return {
        name, ok: report.severity !== 'critical', severity: report.severity,
        detail: prefix + report.summary,
    };
}

const checks: ProbeCheck[] = [];
const install = preflight();
checks.push({ name: 'installation', ok: install.ok, detail: install.ok ? 'preflight passed' : 'preflight failed' });

if (!install.ok) {
    console.log(JSON.stringify({ healthy: false, exitCode: 2, checks, output: install.output.split('\n').slice(-15) }, null, 2));
    process.exit(2);
}

if (process.env.CRAWL_JOB_HEALTHCHECK_DATA === '1') {
    try {
        checks.push(lastCrawl());
    } catch {
        checks.push({ name: 'last_crawl', ok: false, severity: 'unknown', detail: 'could not evaluate stored metrics' });
    }
} else {
    checks.push({ name: 'last_crawl', ok: true, skipped: true, detail: 'not asked (CRAWL_JOB_HEALTHCHECK_DATA is not 1)' });
}

const healthy = checks.every((check) => check.ok);
console.log(JSON.stringify({ healthy, exitCode: healthy ? 0 : 1, checks }, null, 2));
process.exit(healthy ? 0 : 1);
