/**
 * src/utils/reportGenerator.ts
 *
 * Unified monitoring report — combines metrics, health checks, rate limits,
 * dedup stats, and liveness distribution into a single comprehensive report.
 *
 * Usage:
 *   npm run monitor:report        # Print report to console
 *   npm run monitor:report:json   # Export as JSON to storage/
 */

import { getMetricsSnapshot, type MetricsSnapshot } from './metrics.js';
import { getHealthStatus, type HealthReport, type HealthSeverity } from './healthCheck.js';
import { getDedupStats } from './dedup.js';
import { getAllDomainStats } from './domainQueue.js';
import { getViolationHistory } from './rateLimitHandler.js';
import { getStoreSize } from './dedupStore.js';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from 'crawlee';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MonitorReport {
    generatedAt: string;
    uptime: { seconds: number; minutes: number; startedAt: number };
    summary: {
        severity: HealthSeverity;
        jobsExtracted: number;
        jobsStored: number;
        jobsDeduplicated: number;
        dedupRatioPct: number;
        successRatePct: number;
        requestsPerMinute: number;
        rateLimitHits: number;
        proxyFailures: number;
        currentMemoryMb: number;
        avgResponseTimeMs: number;
    };
    metrics: MetricsSnapshot;
    health: HealthReport;
    dedup: Awaited<ReturnType<typeof getDedupStats>>;
    rateLimits: {
        domains: Array<{
            domain: string;
            requestsLastMinute: number;
            maxRequestsPerMinute: number;
            activeConcurrent: number;
            totalRequests: number;
            totalBlocked: number;
            recentViolations24h: number;
        }>;
        violationsLast24h: number;
        totalViolations: number;
    };
    liveness: {
        lastChecked: string;
        staleJobsPending: number;
        distributionAvailable: boolean;
        note: string;
    };
}

// ─── ANSI Colours ─────────────────────────────────────────────────────────────

const C = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    green: '\x1b[32m',
    cyan: '\x1b[36m',
    grey: '\x1b[90m',
};

function severityColor(sev: HealthSeverity): string {
    return sev === 'healthy' ? C.green : sev === 'degraded' ? C.yellow : C.red;
}

// ─── Report Generator ─────────────────────────────────────────────────────────

export async function generateMonitorReport(): Promise<MonitorReport> {
    const metrics = getMetricsSnapshot();
    const health = getHealthStatus();
    const dedupStats = await getDedupStats();

    // Rate limit data
    const allDomains = await getAllDomainStats();
    const violations = getViolationHistory();
    const now = Date.now();
    const recentViolations = violations.filter(
        v => (now - v.timestamp.getTime()) < 24 * 60 * 60 * 1000
    );

    const domainReports = allDomains.map(d => {
        const recent24h = violations.filter(
            v => v.domain === d.domain &&
                (now - v.timestamp.getTime()) < 24 * 60 * 60 * 1000
        ).length;
        return {
            domain: d.domain,
            requestsLastMinute: d.requestsLastMinute,
            maxRequestsPerMinute: d.maxRequestsPerMinute,
            activeConcurrent: d.activeConcurrent,
            totalRequests: d.totalRequests,
            totalBlocked: d.totalBlocked,
            recentViolations24h: recent24h,
        };
    });

    // Liveness data — check if health report file exists
    let livenessAvailable = false;
    let staleJobs = 0;
    try {
        const healthPath = join(process.cwd(), 'storage', 'health-report.json');
        if (existsSync(healthPath)) {
            const raw = readFileSync(healthPath, 'utf-8');
            const parsed = JSON.parse(raw);
            livenessAvailable = true;
            // Extract liveness distribution from the jobs table if available
        }
    } catch {
        // liveness data not available
    }

    const report: MonitorReport = {
        generatedAt: new Date().toISOString(),
        uptime: {
            seconds: metrics.uptimeSeconds,
            minutes: Math.round(metrics.uptimeSeconds / 60),
            startedAt: metrics.crawlStartedAt,
        },
        summary: {
            severity: health.severity,
            jobsExtracted: metrics.jobsExtracted,
            jobsStored: metrics.jobsStored,
            jobsDeduplicated: metrics.jobsDeduplicated,
            dedupRatioPct: metrics.dedupRatioPct,
            successRatePct: metrics.successRatePct,
            requestsPerMinute: metrics.requestsPerMinute,
            rateLimitHits: metrics.rateLimitHits,
            proxyFailures: metrics.proxyFailures,
            currentMemoryMb: metrics.currentMemoryMb,
            avgResponseTimeMs: metrics.avgResponseTimeMs,
        },
        metrics,
        health,
        dedup: dedupStats,
        rateLimits: {
            domains: domainReports,
            violationsLast24h: recentViolations.length,
            totalViolations: violations.length,
        },
        liveness: {
            lastChecked: new Date().toISOString(),
            staleJobsPending: staleJobs,
            distributionAvailable: livenessAvailable,
            note: livenessAvailable
                ? 'Liveness distribution available in health report'
                : 'Run `npm run liveness:report` to generate liveness distribution',
        },
    };

    return report;
}

// ─── Pretty Print ─────────────────────────────────────────────────────────────

export function printMonitorReport(report: MonitorReport): void {
    const s = report.summary;

    console.log(`\n${C.bold}${C.cyan}╔══════════════════════════════════════════════════════════╗${C.reset}`);
    console.log(`${C.bold}${C.cyan}║           Crawl-Job — Unified Monitoring Report           ║${C.reset}`);
    console.log(`${C.bold}${C.cyan}╚══════════════════════════════════════════════════════════╝${C.reset}`);
    console.log(`  ${C.grey}Generated: ${report.generatedAt}${C.reset}`);
    console.log(`  ${C.grey}Uptime: ${report.uptime.minutes} min${C.reset}\n`);

    // ── Health Severity ──
    const sevIcon = s.severity === 'healthy' ? '✓' : s.severity === 'degraded' ? '⚠' : '✗';
    console.log(`  ${C.bold}Health: ${severityColor(s.severity)}${sevIcon} ${s.severity.toUpperCase()}${C.reset}`);
    for (const check of report.health.checks) {
        if (!check.passed) {
            const col = check.severity === 'critical' ? C.red : C.yellow;
            console.log(`    ${col}[${check.severity.toUpperCase()}] ${check.reason}${C.reset}`);
        }
    }

    // ── Jobs ──
    console.log(`\n  ${C.bold}Jobs${C.reset}`);
    console.log(`    Extracted:  ${s.jobsExtracted}`);
    console.log(`    Stored:     ${s.jobsStored}`);
    console.log(`    Dedup'd:    ${s.jobsDeduplicated} (${s.dedupRatioPct}%)`);
    console.log(`    Store size: ${report.dedup.storeSize} fingerprints`);

    // ── Performance ──
    console.log(`\n  ${C.bold}Performance${C.reset}`);
    console.log(`    Success rate:  ${s.successRatePct}%`);
    console.log(`    RPM:           ${s.requestsPerMinute}`);
    console.log(`    Avg resp. time: ${s.avgResponseTimeMs}ms`);
    const p95Col = s.avgResponseTimeMs > 5000 ? C.red : s.avgResponseTimeMs > 2000 ? C.yellow : C.green;
    console.log(`    P95 resp. time: ${p95Col}${report.metrics.p95ResponseTimeMs}ms${C.reset}`);
    console.log(`    Memory:        ${s.currentMemoryMb} MB (peak: ${report.metrics.peakMemoryMb} MB)`);

    // ── Rate Limits ──
    console.log(`\n  ${C.bold}Rate Limits${C.reset}`);
    console.log(`    Total violations:   ${report.rateLimits.totalViolations}`);
    const violCol = report.rateLimits.violationsLast24h > 10 ? C.red : report.rateLimits.violationsLast24h > 3 ? C.yellow : C.green;
    console.log(`    Last 24h violations: ${violCol}${report.rateLimits.violationsLast24h}${C.reset}`);
    console.log(`    Rate limit hits:    ${s.rateLimitHits}`);
    console.log(`    Proxy failures:     ${s.proxyFailures}`);

    // Top domains by request volume
    if (report.rateLimits.domains.length > 0) {
        console.log(`\n  ${C.bold}Top Domains${C.reset}`);
        const top = report.rateLimits.domains
            .sort((a, b) => b.totalRequests - a.totalRequests)
            .slice(0, 5);
        for (const d of top) {
            const violFlag = d.recentViolations24h > 0
                ? ` ${C.red}⚠ ${d.recentViolations24h}v${C.reset}`
                : '';
            console.log(`    ${C.bold}${d.domain}${C.reset}: ${d.totalRequests} req, ${d.requestsLastMinute}/${d.maxRequestsPerMinute} RPM, ${d.totalBlocked} blocked${violFlag}`);
        }
    }

    // ── Liveness ──
    console.log(`\n  ${C.bold}Liveness${C.reset}`);
    if (report.liveness.distributionAvailable) {
        console.log(`    ${C.green}Distribution data available${C.reset}`);
    } else {
        console.log(`    ${C.yellow}${report.liveness.note}${C.reset}`);
    }
    console.log(`    Stale jobs pending: ${report.liveness.staleJobsPending}`);

    console.log(`\n${C.bold}${C.cyan}══════════════════════════════════════════════════════════${C.reset}\n`);
}

// ─── CLI Entrypoint ──────────────────────────────────────────────────────────

export async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const jsonOutput = args.includes('--json');

    const report = await generateMonitorReport();

    if (jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printMonitorReport(report);
    }

    // Exit with non-zero if health is critical
    process.exit(report.summary.severity === 'critical' ? 1 : 0);
}

// Allow direct execution
const isMain = process.argv[1]?.endsWith('reportGenerator.ts') ||
    process.argv[1]?.endsWith('reportGenerator.js');
if (isMain) {
    main().catch(err => {
        console.error('Report generation failed:', err);
        process.exit(1);
    });
}
