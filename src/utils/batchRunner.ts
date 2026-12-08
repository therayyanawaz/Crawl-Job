#!/usr/bin/env tsx
/**
 * src/utils/batchRunner.ts
 *
 * Batch processing system for bulk job evaluation.
 * Ported from career-ops/batch/batch-runner.sh.
 *
 * Usage:
 *   npx tsx src/utils/batchRunner.ts --input batch/input.tsv
 *   npx tsx src/utils/batchRunner.ts --parallel 3
 *   npx tsx src/utils/batchRunner.ts --dry-run
 *   npx tsx src/utils/batchRunner.ts --status
 *   npx tsx src/utils/batchRunner.ts --watch
 */

import '../config/env.js'; // validate configuration before any command logic
import { readFileSync, existsSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { log } from 'crawlee';
import { isDirectExecution } from './entrypoint.js';

// ─── Types ────────────────────────────────────────────────────────────────────

interface BatchEntry {
    id: string;
    url: string;
    title: string;
    company: string;
    status: 'pending' | 'processing' | 'completed' | 'failed' | 'rate_limited';
}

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
};

// ─── State Management ─────────────────────────────────────────────────────────

class BatchState {
    private entries: Map<string, BatchEntry> = new Map();
    private stateFile: string;

    constructor(stateFile: string) {
        this.stateFile = stateFile;
    }

    load(): void {
        if (!existsSync(this.stateFile)) return;
        const lines = readFileSync(this.stateFile, 'utf-8').trim().split('\n');
        for (const line of lines) {
            const [id, url, title, company, status] = line.split('\t');
            if (id && url) {
                this.entries.set(id, {
                    id,
                    url,
                    title: title ?? '',
                    company: company ?? '',
                    status: (status as BatchEntry['status']) ?? 'pending',
                });
            }
        }
    }

    save(): void {
        const dir = dirname(this.stateFile);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

        const lines: string[] = [];
        for (const entry of this.entries.values()) {
            lines.push(`${entry.id}\t${entry.url}\t${entry.title}\t${entry.company}\t${entry.status}`);
        }
        writeFileSync(this.stateFile, lines.join('\n') + '\n');
    }

    getPending(): BatchEntry[] {
        return [...this.entries.values()].filter(e => e.status === 'pending');
    }

    getFailed(): BatchEntry[] {
        return [...this.entries.values()].filter(e => e.status === 'failed');
    }

    getCompleted(): BatchEntry[] {
        return [...this.entries.values()].filter(e => e.status === 'completed');
    }

    getProcessing(): BatchEntry[] {
        return [...this.entries.values()].filter(e => e.status === 'processing');
    }

    /** Returns all entries. */
    getAllEntries(): Map<string, BatchEntry> {
        return this.entries;
    }


    markProcessing(id: string): void {
        const entry = this.entries.get(id);
        if (entry) entry.status = 'processing';
    }

    markCompleted(id: string): void {
        const entry = this.entries.get(id);
        if (entry) entry.status = 'completed';
    }

    markFailed(id: string): void {
        const entry = this.entries.get(id);
        if (entry) entry.status = 'failed';
    }

    markRateLimited(id: string): void {
        const entry = this.entries.get(id);
        if (entry) entry.status = 'rate_limited';
    }

    summary(): { total: number; pending: number; processing: number; completed: number; failed: number; rateLimited: number } {
        const all = [...this.entries.values()];
        return {
            total: all.length,
            pending: all.filter(e => e.status === 'pending').length,
            processing: all.filter(e => e.status === 'processing').length,
            completed: all.filter(e => e.status === 'completed').length,
            failed: all.filter(e => e.status === 'failed').length,
            rateLimited: all.filter(e => e.status === 'rate_limited').length,
        };
    }
}

// ─── Entry Processing ─────────────────────────────────────────────────────────

/**
 * The stage pipeline this command promises (fetch/hydrate → evaluate → report →
 * CV/artifact → tracker transition) is **not implemented**.
 *
 * Returning `true` from a placeholder used to mark every entry `completed` and
 * report a successful batch without producing a single artifact. The runner now
 * refuses to run instead of fabricating completion; `--dry-run` still prints an
 * operation plan so operators can see what would be processed.
 */
class BatchNotImplementedError extends Error {
    constructor() {
        super(
            'Batch processing is not implemented: no fetch, evaluation, report, CV or tracker ' +
            'stages exist yet. Nothing was marked completed. Use --dry-run to preview the input, ' +
            'or run the evaluation pipeline directly (npm run tracker evaluate).'
        );
        this.name = 'BatchNotImplementedError';
    }
}

// ─── Batch Runner ─────────────────────────────────────────────────────────────

async function runBatch(config: BatchConfig): Promise<void> {
    const state = new BatchState(config.stateFile);
    state.load();

    // Load input file if state is empty (never persisted for a dry run).
    if (state.summary().total === 0) {
        const inputContent = readFileSync(config.inputFile, 'utf-8');
        const lines = inputContent.trim().split('\n').slice(1); // Skip header
        for (const line of lines) {
            const [url, title, company] = line.split('\t');
            if (url) {
                const id = url.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 64);
                state.getAllEntries().set(id, {
                    id,
                    url,
                    title: title ?? '',
                    company: company ?? '',
                    status: 'pending',
                });
            }
        }
        // Deliberately not persisted here: a refused (non-dry-run) batch must not
        // leave a state file implying work was accepted. `--dry-run` is pure.
    }

    const pending = state.getPending();
    if (pending.length === 0) {
        log.info('[Batch] All entries processed. Final summary:');
        printSummary(state);
        return;
    }

    // Dry-run is a pure operation plan: no state rewrite, no external calls.
    if (config.dryRun) {
        log.info(`[Batch] DRY-RUN: ${pending.length} pending entr(y/ies) would be processed`);
        for (const entry of pending) {
            log.info(`[Batch] DRY-RUN: ${entry.title || '(no title)'} @ ${entry.company || '(no company)'} — ${entry.url}`);
        }
        log.info('[Batch] DRY-RUN complete. No files, state or tracker records were changed.');
        return;
    }

    throw new BatchNotImplementedError();
}

function printSummary(state: BatchState): { total: number; pending: number; completed: number; failed: number; rateLimited: number; time: number } {
    const s = state.summary();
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
        const state = new BatchState(config.stateFile);
        state.load();
        printSummary(state);
        return;
    }

    if (config.watch) {
        log.info('[Batch] Watch mode — press Ctrl+C to stop');
        const interval = setInterval(() => {
            const state = new BatchState(config.stateFile);
            state.load();
            printSummary(state);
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
    if (err instanceof BatchNotImplementedError) {
        log.error(`[Batch] ✗ ${err.message}`);
        process.exit(3); // distinct from generic failure: "not supported"
    }
        log.error(`[Batch] Fatal error: ${err.message}`);
        process.exit(1);
    });
}
