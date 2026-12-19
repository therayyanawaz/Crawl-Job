/**
 * src/utils/metrics.ts
 *
 * Lightweight, zero-dependency metrics accumulator for the crawl process.
 *
 * DESIGN CHOICES
 * ──────────────
 * • Pure in-memory — every counter is a plain number/Map held in module scope.
 *   No Redis, no Prometheus, no extra processes. Works on any headless box.
 *
 * • Sliding RPM window — we keep a rolling array of request timestamps from the
 *   last 60 seconds (same technique as domainQueue.ts) to compute real RPM
 *   without ever storing unbounded history.
 *
 * • Periodic JSON flush to ./storage/metrics-snapshot.json — a crash loses at
 *   most FLUSH_INTERVAL_MS (default 2 min) of metric history. The file is used
 *   by external one-liner checks (`cat storage/metrics-snapshot.json`).
 *
 * • All public functions are synchronous — calling them inside Crawlee hooks
 *   adds zero async overhead to the hot path.
 */

import * as fs from 'fs';
import * as path from 'path';
import { log } from 'crawlee';
import { metricsSnapshotFile } from './statePaths.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Where a snapshot came from: this process, the last flush, or nowhere. */
export type MetricsSource = 'live' | 'file' | 'none';

export interface StageTiming {
    count: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
}

export interface MetricsSnapshot {
    /**
     * 'live'  — counters from this process (a crawl is running here).
     * 'file'  — the last flushed snapshot on disk (a crawl ran earlier).
     * 'none'  — nothing has ever been measured; every figure below is unknown.
     */
    source: MetricsSource;

    /** ISO timestamp of when this snapshot was taken. */
    snapshotAt: string;

    /** Total requests that reached the requestHandler (any outcome). */
    requestsStarted: number;

    /** Requests that completed without an unhandled exception. */
    requestsSucceeded: number;

    /** Requests accepted but neither finished nor failed yet. */
    requestsInFlight: number;

    /** Requests that hit failedRequestHandler (all retries exhausted). */
    requestsFailed: number;

    /**
     * Success rate 0–100 over COMPLETED requests, or null when nothing has
     * completed. A crawl that has done nothing is not 100% successful.
     */
    successRatePct: number | null;

    /** Total validated job records extracted and evaluated by dedup. */
    jobsExtracted: number;

    /** Job records skipped by dedup. */
    jobsDeduplicated: number;

    /** Job records successfully persisted to DB. */
    jobsStored: number;

    /** Job records that failed to persist to DB. */
    jobsPersistenceFailed: number;

    /** Extraction throughput over total uptime. */
    jobsPerMinute: number;

    /**
     * Percent of candidate records that dedup rejected: deduplicated /
     * (extracted + deduplicated). Null until at least one record is seen.
     */
    dedupRatioPct: number | null;

    /** HTTP 429 or 403 events recorded across all domains. */
    rateLimitHits: number;

    /** Proxy validation/connection failures. */
    proxyFailures: number;

    /** Requests per minute over the last 60 seconds (sliding window). */
    requestsPerMinute: number;

    /** Average response time in ms over the last 100 requests. */
    avgResponseTimeMs: number;

    /** p95 response time in ms over the last 100 requests. */
    p95ResponseTimeMs: number;
    /** Per-stage wall-clock durations, recorded by the caller (W44). */
    stageTimings: Record<string, StageTiming>;

    /** Peak memory usage recorded (RSS in MB). */
    peakMemoryMb: number;

    /** Current process RSS memory in MB. */
    currentMemoryMb: number;

    /** Unix epoch when the crawl started, or null when no crawl ran here. */
    crawlStartedAt: number | null;

    /** Elapsed time in seconds since start, or null when no crawl ran here. */
    uptimeSeconds: number | null;

    /** When the snapshot was written to disk (ISO), or null for live/none. */
    flushedAt: string | null;

    /** One sentence stating what these numbers do and do not cover. */
    statement: string;

    /** Last time a job was successfully extracted (Unix epoch ms), or 0. */
    lastJobExtractedAt: number;
}

// ─── Internal State ───────────────────────────────────────────────────────────

/** True once initMetrics() has run in this process. */
let metricsLive = false;
let lastFlushedAt: string | null = null;
let crawlStartedAt = 0;
let requestsStarted = 0;
let requestsSucceeded = 0;
let requestsFailed = 0;
let jobsExtracted = 0;
let jobsDeduplicated = 0;
let jobsStored = 0;
let jobsPersistenceFailed = 0;
let rateLimitHits = 0;
let proxyFailures = 0;
let peakMemoryMb = 0;
let lastJobAt = 0;

/** Rolling timestamps (epoch ms) for sliding-window RPM. */
const rpmWindow: number[] = [];

/** Ring buffer of the last 100 response times (ms) for average calculation. */
const responseTimes: number[] = [];
const RT_RING_SIZE = 100;

let flushTimerId: ReturnType<typeof setInterval> | null = null;

const METRICS_PATH = metricsSnapshotFile();
const FLUSH_INTERVAL_MS = Number(process.env.METRICS_FLUSH_INTERVAL_MS ?? 120_000); // 2 min

// ─── Init / Cleanup ───────────────────────────────────────────────────────────

/** Call once at the very start of runCrawler(). */
export function initMetrics(): void {
    metricsLive = true;
    resetStageTimings();
    lastFlushedAt = null;
    crawlStartedAt = Date.now();
    requestsStarted = 0;
    requestsSucceeded = 0;
    requestsFailed = 0;
    jobsExtracted = 0;
    jobsDeduplicated = 0;
    jobsStored = 0;
    jobsPersistenceFailed = 0;
    rateLimitHits = 0;
    proxyFailures = 0;
    peakMemoryMb = 0;
    lastJobAt = 0;
    rpmWindow.length = 0;
    responseTimes.length = 0;

    if (flushTimerId !== null) clearInterval(flushTimerId);
    flushTimerId = setInterval(() => flushMetrics(), FLUSH_INTERVAL_MS);

    log.info('[Metrics] Initialised. Flush interval: ' + (FLUSH_INTERVAL_MS / 1000) + 's.');
}

/** Flush to disk and stop flush timer. Call in finally block. */
export function closeMetrics(): void {
    if (flushTimerId !== null) {
        clearInterval(flushTimerId);
        flushTimerId = null;
    }
    flushMetrics();
    metricsLive = false;
    log.info('[Metrics] Final snapshot written.');
}

// ─── Record Helpers ───────────────────────────────────────────────────────────

/** Call at the START of every requestHandler invocation. */
export function recordRequestStarted(): void {
    requestsStarted++;
    rpmWindow.push(Date.now());
    // Prune entries older than 60 s from the RPM window
    const cutoff = Date.now() - 60_000;
    while (rpmWindow.length > 0 && rpmWindow[0] < cutoff) rpmWindow.shift();

    // Track peak memory
    const rss = process.memoryUsage().rss / 1_048_576; // bytes → MB
    if (rss > peakMemoryMb) peakMemoryMb = rss;
}

/** Call when a request completes successfully (no exception). */
export function recordRequestSuccess(responseTimeMs?: number): void {
    requestsSucceeded++;

    if (
        responseTimeMs === undefined ||
        !Number.isFinite(responseTimeMs) ||
        responseTimeMs < 0
    ) {
        return;
    }

    // Ring-buffer insert
    if (responseTimes.length >= RT_RING_SIZE) responseTimes.shift();
    responseTimes.push(responseTimeMs);
}

/** Call inside failedRequestHandler. */
export function recordRequestFailed(): void {
    requestsFailed++;
}

/** Call after every successful pushData() in routes.ts. */
export function recordJobExtracted(): void {
    jobsExtracted++;
    lastJobAt = Date.now();
}

/** Call when dedup skips a job. */
export function recordJobDeduplicated(): void {
    jobsDeduplicated++;
}

/** Call after a successful DB insert for a job. */
export function recordJobStored(): void {
    jobsStored++;
}

/** Call when a job fails DB persistence. */
export function recordJobPersistenceFailed(): void {
    jobsPersistenceFailed++;
}

/** Call when a 429 / 403 rate-limit event is detected. */
export function recordRateLimitHit(): void {
    rateLimitHits++;
}

/** Call when a proxy validation/connection failure occurs. */
export function recordProxyFailure(): void {
    proxyFailures++;
}

// ─── Stage timings (W44) ─────────────────────────────────────────────────────
//
// Real stages are timed by the code that runs them, so a budget can be checked
// against something that actually happened. Only the most recent window is kept
// so memory is bounded on a long crawl.

const STAGE_WINDOW = Number(process.env.STAGE_TIMING_WINDOW ?? 500);
const stageSamples = new Map<string, number[]>();

/** Records one real stage duration. Cheap enough to call per job. */
export function recordStageDuration(stage: string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const samples = stageSamples.get(stage) ?? [];
    samples.push(durationMs);
    if (samples.length > STAGE_WINDOW) samples.shift();
    stageSamples.set(stage, samples);
}

function percentile(sorted: number[], fraction: number): number {
    if (sorted.length === 0) return 0;
    const index = Math.max(0, Math.ceil(sorted.length * fraction) - 1);
    return Math.round(sorted[index] * 10) / 10;
}

function summarizeStages(): Record<string, StageTiming> {
    const out: Record<string, StageTiming> = {};
    for (const [stage, samples] of stageSamples) {
        const sorted = [...samples].sort((a, b) => a - b);
        out[stage] = {
            count: sorted.length,
            p50Ms: percentile(sorted, 0.5),
            p95Ms: percentile(sorted, 0.95),
            maxMs: Math.round(sorted[sorted.length - 1] * 10) / 10,
        };
    }
    return out;
}

/** Resets stage timings; used by init/close so one run cannot inherit another's. */
export function resetStageTimings(): void {
    stageSamples.clear();
}

// ─── Snapshot ─────────────────────────────────────────────────────────────────

/** Returns a point-in-time snapshot of all metrics. Pure read, no side effects. */
export function getMetricsSnapshot(): MetricsSnapshot {
    const now = Date.now();

    // Prune the RPM window before computing
    const cutoff = now - 60_000;
    while (rpmWindow.length > 0 && rpmWindow[0] < cutoff) rpmWindow.shift();

    const completed = requestsSucceeded + requestsFailed;
    // No completed request means the rate is unknown, not perfect.
    const successRatePct = completed > 0
        ? Math.round((requestsSucceeded / completed) * 100)
        : null;

    const avgResponseTimeMs = responseTimes.length > 0
        ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length)
        : 0;
    const p95ResponseTimeMs = responseTimes.length > 0
        ? (() => {
            const sorted = [...responseTimes].sort((a, b) => a - b);
            const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
            return Math.round(sorted[index]);
        })()
        : 0;

    const currentMemoryMb = Math.round(process.memoryUsage().rss / 1_048_576);
    const startedAt = metricsLive && crawlStartedAt > 0 ? crawlStartedAt : null;
    const uptimeSeconds = startedAt === null ? null : Math.round((now - startedAt) / 1000);
    const uptimeMinutes = startedAt === null ? null : Math.max(1 / 60, (now - startedAt) / 60_000);
    const candidates = jobsExtracted + jobsDeduplicated;
    const dedupRatioPct = candidates > 0
        ? Math.round((jobsDeduplicated / candidates) * 1000) / 10
        : null;
    const jobsPerMinute = uptimeMinutes === null
        ? 0
        : Math.round((jobsExtracted / uptimeMinutes) * 10) / 10;
    const inFlight = Math.max(0, requestsStarted - requestsSucceeded - requestsFailed);
    const source: MetricsSource = metricsLive ? 'live' : 'none';

    return {
        source,
        snapshotAt: new Date().toISOString(),
        requestsStarted,
        requestsSucceeded,
        requestsFailed,
        requestsInFlight: inFlight,
        successRatePct,
        jobsExtracted,
        jobsDeduplicated,
        jobsStored,
        jobsPersistenceFailed,
        jobsPerMinute,
        dedupRatioPct,
        rateLimitHits,
        proxyFailures,
        requestsPerMinute: rpmWindow.length,  // count within rolling 60s = RPM
        avgResponseTimeMs,
        p95ResponseTimeMs,
        stageTimings: summarizeStages(),
        peakMemoryMb: Math.round(peakMemoryMb),
        currentMemoryMb,
        crawlStartedAt: startedAt,
        uptimeSeconds,
        flushedAt: lastFlushedAt,
        lastJobExtractedAt: lastJobAt,
        statement: statementFor(source, completed, inFlight, null),
    };
}

// ─── Flush to Disk ────────────────────────────────────────────────────────────

function flushMetrics(): void {
    const snap = getMetricsSnapshot();
    try {
        fs.mkdirSync(path.dirname(METRICS_PATH), { recursive: true });
        // Atomic: an interrupted flush must not leave a truncated snapshot that
        // external checks would read as a measurement.
        const tmp = `${METRICS_PATH}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...snap, flushedAt: snap.snapshotAt }, null, 2), 'utf-8');
        fs.renameSync(tmp, METRICS_PATH);
        lastFlushedAt = snap.snapshotAt;
    } catch (err: any) {
        log.error(`[Metrics] Flush failed: ${err.message}`);
    }
}

/** One sentence that says what the numbers cover — never more than that. */
function statementFor(
    source: MetricsSource,
    completed: number,
    inFlight: number,
    ageMinutes: number | null,
): string {
    if (source === 'none') {
        return 'No crawl has run in this process and no snapshot has been written yet: every figure below is unknown, not zero.';
    }
    const age = ageMinutes === null
        ? 'live counters from this process'
        : `the last flushed snapshot, ${ageMinutes} min old`;
    const scope = completed === 0
        ? 'no request has completed, so the success rate is unknown'
        : `success rate covers ${completed} completed request(s)`;
    return `Figures come from ${age}; ${scope}${inFlight > 0 ? `, ${inFlight} in flight` : ''}.`;
}

// ─── Reading the stored snapshot ──────────────────────────────────────────────

type MetricsSnapshotRead =
    | { status: 'valid'; snapshot: MetricsSnapshot }
    | { status: 'missing' }
    | { status: 'unavailable'; reason: 'unreadable' | 'invalid' };

const persistedCounters = [
    'requestsStarted', 'requestsSucceeded', 'requestsFailed',
    'jobsExtracted', 'jobsDeduplicated', 'jobsStored', 'jobsPersistenceFailed',
    'rateLimitHits', 'proxyFailures', 'requestsPerMinute',
] as const;

const persistedMeasurements = [
    'jobsPerMinute', 'avgResponseTimeMs', 'p95ResponseTimeMs', 'peakMemoryMb', 'currentMemoryMb',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCounter(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isMeasurement(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isSnapshotTimestamp(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const parts = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!parts || !Number.isFinite(Date.parse(value))) return false;
    // Date.parse can normalize impossible days (such as February 30).
    const day = new Date(parts[1] + 'T00:00:00.000Z');
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === parts[1];
}

function persistedStageTimings(value: unknown): MetricsSnapshot['stageTimings'] | null {
    if (value === undefined) return {}; // older snapshots did not have stage timings
    if (!isRecord(value)) return null;
    const entries: [string, StageTiming][] = [];
    for (const [name, timing] of Object.entries(value)) {
        if (!isRecord(timing)) return null;
        const { count, p50Ms, p95Ms, maxMs } = timing;
        if (!isCounter(count) || !isMeasurement(p50Ms) || !isMeasurement(p95Ms) || !isMeasurement(maxMs)) return null;
        entries.push([name, { count, p50Ms, p95Ms, maxMs }]);
    }
    return Object.fromEntries(entries);
}

function parseMetricsSnapshot(parsed: unknown): MetricsSnapshot | null {
    if (!isRecord(parsed) || !isSnapshotTimestamp(parsed.snapshotAt) || !isCounter(parsed.requestsStarted)) return null;
    // Existing writers record live data before flushing; older snapshots omit source.
    if (parsed.source !== undefined && parsed.source !== 'live' && parsed.source !== 'file') return null;
    const flushedAt = parsed.flushedAt ?? parsed.snapshotAt;
    if (!isSnapshotTimestamp(flushedAt)) return null;

    const snapshot = blankSnapshot();
    for (const key of persistedCounters) {
        const value = parsed[key];
        if (value === undefined) continue; // optional fields in older snapshots
        if (!isCounter(value)) return null;
        snapshot[key] = value;
    }
    for (const key of persistedMeasurements) {
        const value = parsed[key];
        if (value === undefined) continue;
        if (!isMeasurement(value)) return null;
        snapshot[key] = value;
    }
    if (parsed.lastJobExtractedAt !== undefined) {
        if (!isCounter(parsed.lastJobExtractedAt) || !Number.isFinite(new Date(parsed.lastJobExtractedAt).getTime())) return null;
        snapshot.lastJobExtractedAt = parsed.lastJobExtractedAt;
    }
    const stageTimings = persistedStageTimings(parsed.stageTimings);
    if (stageTimings === null) return null;
    const completed = snapshot.requestsSucceeded + snapshot.requestsFailed;
    const inFlight = Math.max(0, snapshot.requestsStarted - completed);
    const dedupCandidates = snapshot.jobsExtracted + snapshot.jobsDeduplicated;
    const ageMinutes = Math.max(0, Math.round((Date.now() - Date.parse(flushedAt)) / 60_000));
    return {
        ...snapshot,
        source: 'file',
        snapshotAt: parsed.snapshotAt,
        flushedAt,
        // Recompute derivatives instead of repeating a stale writer's verdict.
        requestsInFlight: inFlight,
        successRatePct: completed > 0 ? Math.round((snapshot.requestsSucceeded / completed) * 100) : null,
        dedupRatioPct: dedupCandidates > 0
            ? Math.round((snapshot.jobsDeduplicated / dedupCandidates) * 1000) / 10
            : null,
        stageTimings,
        statement: statementFor('file', completed, inFlight, ageMinutes),
    };
}

/** Read historical evidence without conflating a fresh volume and an unusable snapshot. */
export function readMetricsSnapshot(filePath: string = METRICS_PATH): MetricsSnapshotRead {
    let raw: string;
    try {
        // A misplaced FIFO should not block the probe. Check the opened object.
        const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
        try {
            if (!fs.fstatSync(fd).isFile()) return { status: 'unavailable', reason: 'unreadable' };
            raw = fs.readFileSync(fd, 'utf-8');
        } finally {
            fs.closeSync(fd);
        }
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            try {
                fs.lstatSync(filePath); // a dangling symlink is not a fresh volume
            } catch (entryErr) {
                if ((entryErr as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
            }
        }
        return { status: 'unavailable', reason: 'unreadable' };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { status: 'unavailable', reason: 'invalid' };
    }
    const snapshot = parseMetricsSnapshot(parsed);
    return snapshot === null ? { status: 'unavailable', reason: 'invalid' } : { status: 'valid', snapshot };
}

/** The last usable flushed snapshot, marked 'file'; otherwise no measurement. */
export function loadMetricsSnapshot(filePath: string = METRICS_PATH): MetricsSnapshot | null {
    const result = readMetricsSnapshot(filePath);
    if (result.status === 'valid') return result.snapshot;
    if (result.status === 'unavailable') log.error('[Metrics] Stored snapshot is unreadable or invalid; ignored.');
    return null;
}

/** A snapshot with nothing measured, so callers can say "unknown". */
export function blankSnapshot(): MetricsSnapshot {
    return {
        source: 'none',
        snapshotAt: new Date(0).toISOString(),
        requestsStarted: 0,
        requestsSucceeded: 0,
        requestsFailed: 0,
        requestsInFlight: 0,
        successRatePct: null,
        jobsExtracted: 0,
        jobsDeduplicated: 0,
        jobsStored: 0,
        jobsPersistenceFailed: 0,
        jobsPerMinute: 0,
        dedupRatioPct: null,
        rateLimitHits: 0,
        proxyFailures: 0,
        requestsPerMinute: 0,
        avgResponseTimeMs: 0,
        p95ResponseTimeMs: 0,
        stageTimings: {},
        peakMemoryMb: 0,
        currentMemoryMb: 0,
        crawlStartedAt: null,
        uptimeSeconds: null,
        flushedAt: null,
        lastJobExtractedAt: 0,
        statement: statementFor('none', 0, 0, null),
    };
}

/** The live snapshot when this process is crawling, otherwise the stored one. */
export function currentOrStoredSnapshot(filePath: string = METRICS_PATH): MetricsSnapshot {
    if (metricsLive) return getMetricsSnapshot();
    return loadMetricsSnapshot(filePath) ?? blankSnapshot();
}

// ─── Formatted Log Line ───────────────────────────────────────────────────────

/**
 * Emits a compact one-line metrics summary to the Crawlee log.
 * Called periodically by the health-check timer in main.ts.
 */
export function logMetricsSummary(): void {
    const s = getMetricsSnapshot();
    const minsAgo = s.lastJobExtractedAt
        ? Math.round((Date.now() - s.lastJobExtractedAt) / 60_000)
        : null;
    const rate = s.successRatePct === null ? 'unknown' : `${s.successRatePct}%`;
    const dedup = s.dedupRatioPct === null ? 'unknown' : `${s.dedupRatioPct}%`;

    log.info(
        `[Metrics] ✓${s.requestsSucceeded} ✗${s.requestsFailed} ` +
        `(${rate} ok) | ` +
        `jobs:${s.jobsExtracted} dedup:${s.jobsDeduplicated} stored:${s.jobsStored} persistFail:${s.jobsPersistenceFailed} | ` +
        `jobs/min:${s.jobsPerMinute} dedupRatio:${dedup} | ` +
        `rpm:${s.requestsPerMinute} avgRt:${s.avgResponseTimeMs}ms p95Rt:${s.p95ResponseTimeMs}ms | ` +
        `429s:${s.rateLimitHits} proxyFail:${s.proxyFailures} | ` +
        `mem:${s.currentMemoryMb}MB ` +
        (minsAgo !== null ? `| lastJob:${minsAgo}m ago` : '| lastJob:never')
    );
}
