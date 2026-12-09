/**
 * W45 — the one health probe the container, the host and the scheduler use.
 *
 * Two questions, deliberately separated:
 *   1. the installation is intact (Node version, built files, dependencies) —
 *      answered by preflight, always asked;
 *   2. the last crawl is healthy — answered from the stored health report, and
 *      only asked when CRAWL_JOB_HEALTHCHECK_DATA=1, because on a fresh volume
 *      there is no crawl to judge yet.
 *
 * Exit codes: 0 healthy, 1 unhealthy, 2 installation broken (preflight failed).
 * The report on stdout is machine-readable so a scheduler can log the reason.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHealthStatus } from './utils/healthCheck.js';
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
    // The report is only a record; the metrics snapshot is what health is
    // judged from. Neither existing means no crawl has happened on this volume.
    if (!existsSync(healthReportFile()) && !existsSync(metricsSnapshotFile())) {
        return { name: 'last_crawl', ok: true, severity: 'unknown', detail: 'no crawl recorded yet; nothing to judge' };
    }
    const report = getHealthStatus();
    return { name: 'last_crawl', ok: report.severity !== 'critical', severity: report.severity, detail: report.summary };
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
    } catch (err) {
        // A probe that cannot read the report must not report health.
        checks.push({ name: 'last_crawl', ok: false, detail: `health report unreadable: ${(err as Error).message}` });
    }
} else {
    checks.push({ name: 'last_crawl', ok: true, skipped: true, detail: 'not asked (CRAWL_JOB_HEALTHCHECK_DATA is not 1)' });
}

const healthy = checks.every((check) => check.ok);
console.log(JSON.stringify({ healthy, exitCode: healthy ? 0 : 1, checks }, null, 2));
process.exit(healthy ? 0 : 1);
