/**
 * W41 — the one place that decides where durable state lives.
 *
 * Modules used to compute `<cwd>/storage/...` independently, so setting
 * CRAWLEE_STORAGE_DIR moved some files and left the rest behind: metrics, the
 * dedup store, the LLM cache, the dead-letter file and health all disagreed with
 * the archives about which directory was 'storage'. Everything now resolves
 * through here, and describeStateRoots() lets an operator see the answer.
 */

import { join, resolve } from 'node:path';

function envPath(value: string | undefined, fallback: string): string {
    return value && value.trim() ? resolve(value.trim()) : resolve(fallback);
}

/** The project root: templates, config, reports and tracker files live here. */
export function projectRoot(): string {
    return envPath(process.env.CRAWL_JOB_TRACKER_DIR, process.cwd());
}

/** The Crawlee storage root (datasets, request queues, archives). */
export function storageRoot(): string {
    return envPath(process.env.CRAWLEE_STORAGE_DIR, join(projectRoot(), 'storage'));
}

/** A path inside the storage root. */
export function storagePath(...segments: string[]): string {
    return join(storageRoot(), ...segments);
}

/** A path inside the project root. */
export function projectPath(...segments: string[]): string {
    return join(projectRoot(), ...segments);
}

/** Batch inputs and the batch state file. */
export function batchDir(): string {
    return envPath(process.env.CRAWL_JOB_BATCH_DIR, projectPath('batch'));
}

export function batchStateFile(): string {
    return envPath(process.env.CRAWL_JOB_STATE_FILE, join(batchDir(), 'batch-state.tsv'));
}

/** Generated job reports (numbering matters: one directory, one allocator). */
export function reportsDir(): string {
    return envPath(process.env.CRAWL_JOB_REPORTS_DIR, projectPath('reports'));
}

export function pipelineFile(): string {
    return envPath(process.env.CRAWL_JOB_PIPELINE_FILE, projectPath('data', 'pipeline.md'));
}

/** The persistence dead-letter file. */
export function deadLetterFile(): string {
    return envPath(process.env.PERSIST_DEAD_LETTER, storagePath('persistence-failures.jsonl'));
}

export function costLedgerFile(): string {
    return envPath(process.env.COST_LEDGER_PATH, storagePath('cost-ledger.json'));
}

export function metricsSnapshotFile(): string {
    return storagePath('metrics-snapshot.json');
}

export function healthReportFile(): string {
    return storagePath('health-report.json');
}

/** The dedup store file lives directly in the storage root. */
export function dedupStoreFile(): string {
    return storagePath('dedup-store.json');
}

export function llmCacheDir(): string {
    return storagePath('llm-cache');
}

/** ChatGPT subscription OAuth tokens (mode 0600, never inside .env files). */
export function llmSubscriptionFile(): string {
    return envPath(process.env.CRAWL_JOB_SUBSCRIPTION_PATH, storagePath('llm-subscription.json'));
}

/** Device-code OAuth tokens (xAI/MiniMax; mode 0600, never inside .env files). */
export function llmDeviceOauthFile(): string {
    return envPath(process.env.CRAWL_JOB_DEVICE_OAUTH_PATH, storagePath('llm-device-oauth.json'));
}

export function archivesRoot(): string {
    return storagePath('archives');
}

/** Logs stay beside the code (documented in OPERATIONS.md) but are named here. */
export function logFile(): string {
    return envPath(process.env.CRAWL_JOB_LOG_FILE, projectPath('log.txt'));
}

export function jsonLogFile(): string {
    return envPath(process.env.CRAWL_JOB_JSON_LOG_FILE, projectPath('log.json'));
}

/** Every root and file this project writes, for doctor/status output. */
export function describeStateRoots(): Array<{ name: string; path: string }> {
    return [
        { name: 'project', path: projectRoot() },
        { name: 'storage', path: storageRoot() },
        { name: 'archives', path: archivesRoot() },
        { name: 'reports', path: reportsDir() },
        { name: 'batch', path: batchDir() },
        { name: 'pipeline', path: pipelineFile() },
        { name: 'dedup store', path: dedupStoreFile() },
        { name: 'llm cache', path: llmCacheDir() },
        { name: 'llm subscription', path: llmSubscriptionFile() },
        { name: 'llm device oauth', path: llmDeviceOauthFile() },
        { name: 'metrics snapshot', path: metricsSnapshotFile() },
        { name: 'health report', path: healthReportFile() },
        { name: 'dead letter', path: deadLetterFile() },
        { name: 'cost ledger', path: costLedgerFile() },
        { name: 'alert journal', path: alertJournalFile() },
        { name: 'log', path: logFile() },
    ];
}

/** Durable record of every alert raised, so a failed channel still leaves a trace. */
export function alertJournalFile(): string {
    return envPath(process.env.ALERT_JOURNAL_PATH, storagePath('alerts.jsonl'));
}
