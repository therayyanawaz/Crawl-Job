#!/usr/bin/env tsx
/**
 * src/utils/batchRunner.ts
 *
 * Resumable batch processing for bulk job evaluation.
 *
 *   npx tsx src/utils/batchRunner.ts --input batch/input.tsv
 *   npx tsx src/utils/batchRunner.ts --parallel 3 --retry-failed
 *   npx tsx src/utils/batchRunner.ts --dry-run
 *   npx tsx src/utils/batchRunner.ts --status
 *   npx tsx src/utils/batchRunner.ts --watch
 *
 * State lives in batch/state.tsv and is written after every entry, so the same
 * command can be re-run after a crash, a rate limit or a reboot and it resumes.
 */

import '../config/env.js'; // validate configuration before any command logic
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { log } from 'crawlee';
import { isDirectExecution } from './entrypoint.js';
import { evaluateJobDescription } from '../services/jdEvaluator.js';
import {
    loadState,
    mergeIntoState,
    newState,
    parseBatchInput,
    planBatch,
    runBatchPlan,
    saveState,
    serializeState,
    type BatchEntry,
    type BatchState as BatchStateFile,
} from './batchJob.js';

// ─── Types ────────────────────────────────────────────────────────────────────

interface BatchConfig {
    inputFile: string;
    outputDir: string;
    stateFile: string;
    parallel: number;
    dryRun: boolean;
    showStatus: boolean;
    watch: boolean;
    minScore: number;
    maxRetries: number;
    retryFailed: boolean;
}

// ─── Default Config ───────────────────────────────────────────────────────────

const BATCH_DIR = resolve(process.cwd(), 'batch');
const DEFAULT_CONFIG: BatchConfig = {
    inputFile: resolve(BATCH_DIR, 'input.tsv'),
    outputDir: BATCH_DIR,
    stateFile: resolve(BATCH_DIR, 'state.tsv'),
    parallel: 1,
    dryRun: false,
    showStatus: false,
    watch: false,
    minScore: 3.0,
    maxRetries: 3,
    retryFailed: false,
};

// ─── State view ─────────────────────────────────────────────────────────────

/** Read-only view over the durable state file (W32: one parser, no duplicates). */
class BatchStateView {
    constructor(private stateFile: string) {}

    load(): BatchStateFile {
        return loadState(this.stateFile) ?? newState([]);
    }

    summary(): { total: number; pending: number; processing: number; completed: number; failed: number; rateLimited: number } {
        const entries = this.load().entries;
        const count = (status: string) => entries.filter((e) => e.status === status).length;
        return {
            total: entries.length,
            pending: count('pending'),
            processing: count('processing'),
            completed: count('completed'),
            failed: count('failed'),
            rateLimited: 0,
        };
    }
}

// ─── Entry processing ───────────────────────────────────────────────────────

/**
 * W32: the run is a real stage pipeline (fetch → evaluate → record), backed by
 * the resumable engine in batchJob.ts. There is deliberately no placeholder
 * success path: an entry is completed only when the evaluator returned a report.
 */
async function fetchDescription(entry: BatchEntry): Promise<string> {
    const response = await fetch(entry.url, {
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; crawl-job batch)' },
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`fetch failed: HTTP ${response.status}`);
    const html = await response.text();
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, '\n')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

async function evaluateEntry(entry: BatchEntry, description: string): Promise<{ score: number; reportFile: string | null }> {
    const result = await evaluateJobDescription(description, { saveReport: true });
    return { score: result.summary.score, reportFile: result.reportFile };
}

// ─── Batch runner ────────────────────────────────────────────────────────────

async function runBatch(config: BatchConfig): Promise<void> {
    // Resolve against the input file, not the CWD: a relative --input from another
    // directory used to scatter state files into an unrelated batch/ folder.
    const stateFile = config.outputDir && config.outputDir !== resolve(process.cwd(), 'batch')
        ? resolve(config.outputDir, 'state.tsv')
        : resolve(dirname(config.inputFile), 'state.tsv');
    const existing = loadState(stateFile);
    const incoming = parseBatchInput(readFileSync(config.inputFile, 'utf-8'));
    const state = existing ? mergeIntoState(existing, incoming) : newState(incoming);
    if (state.entries.length === 0) {
        log.error('[Batch] Input contains no usable job URLs (expected: url<TAB>title<TAB>company).');
        process.exit(1);
    }

    const plan = planBatch(state, { maxRetries: config.maxRetries, retryFailed: config.retryFailed });
    log.info(`[Batch] ${state.entries.length} entries: ${plan.todo.length} to process, ${plan.skipped.length} already done`);

    if (config.dryRun) {
        for (const entry of plan.todo) {
            log.info(`[Batch] DRY-RUN: ${entry.title || '(no title)'} @ ${entry.company || '(no company)'} — ${entry.url}`);
        }
        log.info('[Batch] DRY-RUN complete. No files, state or tracker records were changed.');
        return;
    }

    // Persist immediately: an accepted batch must survive a crash before entry 1.
    saveState(stateFile, state);

    const result = await runBatchPlan(state, plan, {
        fetchDescription,
        evaluate: evaluateEntry,
        persist: (current) => saveState(stateFile, current),
        onEvent: (message) => log.info(`[Batch] ${message}`),
        concurrency: config.parallel,
    });

    printSummary(new BatchStateView(stateFile));
    log.info(`[Batch] Completed ${result.completed} | failed ${result.failed} | remaining ${result.remaining}`);
    if (result.stoppedEarly) {
        log.error(`[Batch] ✗ Stopped: ${result.stoppedEarly}. Re-run the same command to resume.`);
        process.exit(3);
    }
    if (result.failed > 0 || result.remaining > 0) {
        log.error('[Batch] ✗ Some entries did not complete. Re-run with --retry-failed to resume.');
        process.exit(1);
    }
}

function printSummary(view: BatchStateView): { total: number; pending: number; completed: number; failed: number; rateLimited: number; time: number } {
    const s = view.summary();
    const time = Math.round(Date.now() / 1000);

    log.info(`  Total: ${s.total} | Pending: ${s.pending} | Processing: ${s.processing} | Completed: ${s.completed} | Failed: ${s.failed} | Rate-limited: ${s.rateLimited}`);

    return { ...s, time };
}

// ─── CLI Entrypoint ───────────────────────────────────────────────────────────

function parseArgs(): BatchConfig {
    const args = process.argv.slice(2);
    const config = { ...DEFAULT_CONFIG };

    for (let i = 0; i < args.length; i++) {
        switch (args[i]) {
            case '--input':
                config.inputFile = resolve(process.cwd(), args[++i]);
                break;
            case '--output':
                config.outputDir = resolve(process.cwd(), args[++i]);
                config.stateFile = resolve(config.outputDir, 'state.tsv');
                break;
            case '--parallel': {
                // Reject non-positive / non-numeric concurrency before any loop
                // runs: a negative value made the chunked loop non-terminating.
                const rawParallel = args[++i];
                const parsedParallel = Number(rawParallel);
                if (!Number.isInteger(parsedParallel) || parsedParallel < 1 || parsedParallel > 32) {
                    console.error(`[Batch] ✗ --parallel must be an integer between 1 and 32 (received ${JSON.stringify(rawParallel)})`);
                    process.exit(2);
                }
                config.parallel = parsedParallel;
                break;
            }
            case '--dry-run':
                config.dryRun = true;
                break;
            case '--status':
                config.showStatus = true;
                break;
            case '--watch':
                config.watch = true;
                break;
            case '--min-score':
                config.minScore = parseFloat(args[++i]) || 3.0;
                break;
            case '--retries':
                config.maxRetries = parseInt(args[++i], 10) || 3;
                break;
            case '--retry-failed':
                config.retryFailed = true;
                break;
            case '--help':
            case '-h':
                printHelp();
                process.exit(0);
        }
    }

    return config;
}

function printHelp(): void {
    console.log(`
Crawl-Job — Batch Processing Runner
════════════════════════════════════

Processes job listings in bulk through the evaluation pipeline.

Usage:
  npx tsx src/utils/batchRunner.ts [options]

Options:
  --input <file>     Input TSV file (default: batch/input.tsv)
  --output <dir>     Output directory (default: batch/)
  --parallel <N>     Number of parallel workers (default: 1)
  --dry-run          Preview without processing
  --status           Show batch status
  --watch            Watch mode for live updates
  --min-score <N>    Minimum score threshold (default: 3.0)
  --retries <N>      Max retries per entry (default: 3)
  --retry-failed     Re-run entries that failed (up to --retries attempts)
  --help             Show this help

Expected input format (TSV):
  url<tab>title<tab>company

Example:
  npx tsx src/utils/batchRunner.ts --parallel 3 --input batch/jobs.tsv
    `);
}

async function main(): Promise<void> {
    const config = parseArgs();

    if (config.showStatus) {
        printSummary(new BatchStateView(resolve(config.stateFile)));
        return;
    }

    if (config.watch) {
        log.info('[Batch] Watch mode — press Ctrl+C to stop');
        const interval = setInterval(() => {
            printSummary(new BatchStateView(resolve(config.stateFile)));
        }, 5000);
        process.on('SIGINT', () => {
            clearInterval(interval);
            process.exit(0);
        });
        return;
    }

    if (!existsSync(config.inputFile)) {
        log.error(`[Batch] Input file not found: ${config.inputFile}`);
        process.exit(1);
    }

    await runBatch(config);
}

if (isDirectExecution(import.meta.url)) {
    main().catch((err) => {
        log.error(`[Batch] Fatal error: ${err.message}`);
        process.exit(1);
    });
}
