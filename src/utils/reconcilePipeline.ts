/**
 * src/utils/reconcilePipeline.ts
 *
 * Reconcile pipeline.md — sync batch-processed evaluations from batch-state.tsv
 * back into pipeline.md, moving completed entries from the "Pendientes" (Pending)
 * section to the "Procesadas" (Processed) section.
 *
 * Also provides reconcileAll() for the maintenance CLI — a storage-level data
 * consistency check across jobs, archives, and the pipeline file.
 *
 * Ported from career-ops/reconcile-pipeline.mjs.
 *
 * THE PROBLEM
 * The batch runner evaluates offers and records every result in batch-state.tsv,
 * but never writes back to pipeline.md. Offers processed via batch mode
 * therefore stay in the "Pendientes" section forever — the next scan re-surfaces
 * them, leading to duplicate evaluations, duplicate reports, duplicate tracker rows.
 *
 * WHAT THIS DOES
 * For each completed/skipped entry in batch-state.tsv whose URL is still sitting
 * in pipeline.md "Pendientes", move that line to "Procesadas" with its report
 * link, score, and PDF flag.
 *
 * Commands:
 *   tracker reconcile [--dry-run] [--state <path>] [--pipeline <path>]
 *
 * Environment:
 *   CRAWL_JOB_PIPELINE_FILE  — path to pipeline.md (default: data/pipeline.md)
 *   CRAWL_JOB_STATE_FILE     — path to batch-state.tsv (default: batch/batch-state.tsv)
 *   CRAWL_JOB_REPORTS_DIR    — path to reports/ directory (default: reports/)
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { crossStoreCheck } from './operationPlan.js';
import { archivesRoot } from './statePaths.js';
import { writeFileAtomicSync } from './scanCommit.js';
import { randomUUID } from 'node:crypto';
import { trackerEntry, withTrackerWriteLock } from './trackerWriteLock.js';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const PIPELINE_FILE = process.env.CRAWL_JOB_PIPELINE_FILE
    || resolve(PROJECT_ROOT, 'data', 'pipeline.md');
const STATE_FILE = process.env.CRAWL_JOB_STATE_FILE
    || resolve(PROJECT_ROOT, 'batch', 'batch-state.tsv');
const REPORTS_DIR = process.env.CRAWL_JOB_REPORTS_DIR
    || resolve(PROJECT_ROOT, 'reports');
const ARCHIVES_ROOT = archivesRoot();

// ─── Types ────────────────────────────────────────────────────────────────────

interface BatchStateEntry {
    reportNum: string;
    score: string;
}

export interface MovedEntry {
    url: string;
    company: string;
    role: string;
    num: number;
    score: string;
    dup?: boolean;
}

export interface ReconcileResult {
    lines: string[];
    removeIdx: Set<number>;
    movedProcLines: string[];
    moved: MovedEntry[];
    skippedNoReport: Array<{ url: string; reportNum: string }>;
    pendStart: number;
    procStart: number;
    newPendCount: number;
}

// ─── Arg helpers ──────────────────────────────────────────────────────────────

function argValue(args: string[], flag: string): string | null {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

// ─── Parse batch-state.tsv ───────────────────────────────────────────────────

// Columns: id  url  status  started_at  completed_at  report_num  score  error  retries
function parseBatchState(filePath: string): Map<string, BatchStateEntry> {
    const done = new Map<string, BatchStateEntry>();
    const content = readFileSync(filePath, 'utf-8');
    for (const line of content.split(/\r?\n/)) {
        if (!line.trim() || line.startsWith('id\t')) continue;
        const c = line.split('\t');
        if (c.length < 7) continue;
        const [, url, status, , , reportNum, score] = c;
        if (status !== 'completed' && status !== 'skipped') continue;
        if (!url || !url.trim()) continue;
        done.set(url.trim(), { reportNum: (reportNum || '').trim(), score: (score || '').trim() });
    }
    return done;
}

// ─── Report lookup ────────────────────────────────────────────────────────────

function findReportFile(reportFiles: string[], reportNum: string): string | null {
    if (!reportNum || reportNum === '-') return null;
    const n = parseInt(reportNum, 10);
    if (Number.isNaN(n)) return null;
    return reportFiles.find(f => {
        const m = f.match(/^(\d+)-/);
        return m && parseInt(m[1], 10) === n;
    }) || null;
}

function readReportField(reportFile: string | null, field: string): string | null {
    if (!reportFile) return null;
    try {
        const txt = readFileSync(join(REPORTS_DIR, reportFile), 'utf-8');
        const m = txt.match(new RegExp(`^\\*\\*${field}:\\*\\*\\s*(.+)$`, 'm'));
        return m ? m[1].trim() : null;
    } catch { return null; }
}

function resolveScore(stateScore: string, reportFile: string | null): string {
    if (/^\d+(?:\.\d+)?$/.test(stateScore)) return `${stateScore}/5`;
    const rep = readReportField(reportFile, 'Score');
    if (rep) {
        const num = rep.match(/(\d+(?:\.\d+)?)/);
        if (num) return `${num[1]}/5`;
        if (/n\/?a/i.test(rep)) return 'N/A';
    }
    return 'N/A';
}

function resolvePdf(reportFile: string | null): string {
    const rep = readReportField(reportFile, 'PDF');
    if (!rep) return '❌';
    return /not generated/i.test(rep) ? '❌' : '✅';
}

// ─── Parse pipeline.md patterns ───────────────────────────────────────────────

const PENDING_RE = /^##\s+(Pendientes|Pending)\s*$/i;
const PROCESSED_RE = /^##\s+(Procesadas|Processed)\s*$/i;
const SECTION_RE = /^##\s+/;
const PENDING_ITEM_RE = /^- \[\s\]\s+/;

function lineUrl(body: string): string {
    // "{url} | company | role"  ->  "{url}"
    const i = body.indexOf(' |');
    return (i >= 0 ? body.slice(0, i) : body).trim();
}

function sectionEnd(lines: string[], start: number): number {
    for (let i = start + 1; i < lines.length; i++) {
        if (SECTION_RE.test(lines[i])) return i;
    }
    return lines.length;
}

// ─── Main reconcile logic ────────────────────────────────────────────────────

export function reconcilePipeline(
    stateFilePath: string = STATE_FILE,
    pipelineFilePath: string = PIPELINE_FILE,
): ReconcileResult | null {
    if (!existsSync(stateFilePath)) {
        console.log('No batch-state.tsv found — nothing to reconcile.');
        return null;
    }
    if (!existsSync(pipelineFilePath)) {
        console.log('No pipeline.md found — nothing to reconcile.');
        return null;
    }

    const done = parseBatchState(stateFilePath);
    if (done.size === 0) {
        console.log('No completed batch entries in batch-state.tsv — nothing to reconcile.');
        return null;
    }

    // Read report files
    let reportFiles: string[] = [];
    try { reportFiles = readdirSync(REPORTS_DIR).filter(f => f.endsWith('.md')); } catch { /* no reports dir */ }

    // Parse pipeline.md
    const lines = readFileSync(pipelineFilePath, 'utf-8').split(/\r?\n/);

    let pendStart = -1, procStart = -1;
    for (let i = 0; i < lines.length; i++) {
        if (pendStart < 0 && PENDING_RE.test(lines[i])) pendStart = i;
        else if (procStart < 0 && PROCESSED_RE.test(lines[i])) procStart = i;
    }

    if (pendStart < 0) {
        console.log('No "Pendientes" section in pipeline.md — nothing to reconcile.');
        return null;
    }

    const pendEnd = sectionEnd(lines, pendStart);
    const procEnd = procStart >= 0 ? sectionEnd(lines, procStart) : -1;

    // URLs already in Procesadas
    const procUrls = new Set<string>();
    if (procStart >= 0) {
        for (let i = procStart + 1; i < procEnd; i++) {
            const m = lines[i].match(/^- \[x\]\s+(.+)$/i);
            if (!m) continue;
            const parts = m[1].split('|').map(s => s.trim());
            if (parts[1]) procUrls.add(parts[1]);
        }
    }

    // Walk Pendientes, decide keep vs. move
    const removeIdx = new Set<number>();
    const movedProcLines: string[] = [];
    const moved: MovedEntry[] = [];
    const skippedNoReport: Array<{ url: string; reportNum: string }> = [];

    for (let i = pendStart + 1; i < pendEnd; i++) {
        if (!PENDING_ITEM_RE.test(lines[i])) continue; // blank lines, errors → keep
        const body = lines[i].replace(PENDING_ITEM_RE, '');
        const url = lineUrl(body);
        const entry = done.get(url);
        if (!entry) continue; // not processed → keep in Pendientes

        if (procUrls.has(url)) {
            removeIdx.add(i);
            moved.push({ url, company: '', role: '', num: 0, score: '', dup: true });
            continue;
        }

        const reportFile = findReportFile(reportFiles, entry.reportNum);
        if (!reportFile) {
            skippedNoReport.push({ url, reportNum: entry.reportNum || '?' });
            continue;
        }

        const parts = body.split('|').map(s => s.trim());
        const company = parts[1] || '';
        const role = parts[2] || '';
        const score = resolveScore(entry.score, reportFile);
        const pdf = resolvePdf(reportFile);
        const num = parseInt(entry.reportNum, 10);

        movedProcLines.push(`- [x] [${num}](reports/${reportFile}) | ${url} | ${company} | ${role} | ${score} | PDF ${pdf}`);
        moved.push({ url, company, role, num, score, dup: false });
        procUrls.add(url);
        removeIdx.add(i);
    }

    return {
        lines,
        removeIdx,
        movedProcLines,
        moved,
        skippedNoReport,
        pendStart,
        procStart,
        newPendCount: 0, // computed after rebuild
    };
}

export function rebuildPipeline(result: ReconcileResult): string[] {
    const { lines, removeIdx, movedProcLines, procStart, pendStart } = result;
    const out: string[] = [];
    let skipBlankAfterProc = false;

    for (let i = 0; i < lines.length; i++) {
        if (removeIdx.has(i)) continue;
        if (skipBlankAfterProc) {
            skipBlankAfterProc = false;
            if (lines[i].trim() === '') continue;
        }
        out.push(lines[i]);
        if (i === procStart && movedProcLines.length > 0) {
            out.push('', ...movedProcLines);
            skipBlankAfterProc = true;
        }
    }

    // No Procesadas section yet — create one at the end
    if (procStart < 0 && movedProcLines.length > 0) {
        const processedHeader = /Pending/i.test(lines[pendStart]) ? '## Processed' : '## Procesadas';
        if (out.length && out[out.length - 1].trim() !== '') out.push('');
        out.push(processedHeader, '', ...movedProcLines);
    }

    return out;
}

function countPendientes(out: string[]): number {
    let n = 0, inPend = false;
    for (const l of out) {
        if (PENDING_RE.test(l)) { inPend = true; continue; }
        if (SECTION_RE.test(l)) { inPend = false; continue; }
        if (inPend && PENDING_ITEM_RE.test(l)) n++;
    }
    return n;
}

function prepareReconciliation(stateFile: string, pipelineFile: string, write: boolean) {
    const prepare = (pipeline: string) => {
        const result = reconcilePipeline(stateFile, pipeline);
        const out = result?.moved.length ? rebuildPipeline(result) : [];
        let backup: string | undefined;
        if (write && result?.moved.length) {
            const original = readFileSync(pipeline);
            backup = pipeline + '.pre-reconcile.bak';
            try {
                writeFileAtomicSync(backup, original, { exclusive: true });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                backup = pipeline + '.pre-reconcile.' + randomUUID() + '.bak';
                writeFileAtomicSync(backup, original, { exclusive: true });
            }
            writeFileAtomicSync(pipeline, out.join('\n'));
        }
        return { result, out, backup };
    };
    if (!write) return prepare(pipelineFile);
    if (!trackerEntry(pipelineFile)) {
        console.log('No pipeline.md found — nothing to reconcile.');
        return { result: null, out: [], backup: undefined };
    }
    return withTrackerWriteLock(pipelineFile, prepare);
}

// ─── CLI entry point (tracker reconcile) ─────────────────────────────────────

export async function reconcileTracker(args: string[] = []): Promise<void> {
    const DRY_RUN = args.includes('--dry-run');

    if (args.includes('--help') || args.includes('-h')) {
        console.log('Usage: tracker reconcile [--dry-run] [--state <path>] [--pipeline <path>]');
        console.log('  Moves batch-processed offers out of pipeline.md "Pendientes" into "Procesadas".');
        process.exit(0);
    }

    const stateFile = argValue(args, '--state') || STATE_FILE;
    const pipelineFile = argValue(args, '--pipeline') || PIPELINE_FILE;

    console.log('=== Reconcile pipeline.md ===');

    const { result, out, backup } = prepareReconciliation(stateFile, pipelineFile, !DRY_RUN);
    if (!result) return;

    const { moved, skippedNoReport } = result;

    for (const s of skippedNoReport) {
        console.warn(`⚠️  ${s.url} — batch reports report #${s.reportNum} but no reports/${s.reportNum}-*.md found; left in Pendientes.`);
    }

    if (moved.length === 0) {
        console.log('✅ pipeline.md already in sync — nothing to reconcile.');
        return;
    }

    const newPendCount = countPendientes(out);

    const realMoves = moved.filter(m => !m.dup);
    console.log(`🔄 ${realMoves.length} processed entr${realMoves.length === 1 ? 'y' : 'ies'} moved Pendientes → Procesadas:`);
    for (const m of realMoves) console.log(`   + #${m.num} ${m.company} — ${m.role} (${m.score})`);
    const dups = moved.filter(m => m.dup);
    if (dups.length) console.log(`🧹 ${dups.length} stale Pendientes entr${dups.length === 1 ? 'y' : 'ies'} dropped (already in Procesadas).`);
    console.log(`📋 Pendientes now: ${newPendCount} entr${newPendCount === 1 ? 'y' : 'ies'}`);

    if (DRY_RUN) {
        console.log('(dry-run — no changes written)');
        return;
    }

    console.log(`✅ pipeline.md updated (backup: ${backup})`);
}

// ─── Storage-level data consistency check (used by maintenance.ts) ───────────

interface VerifyCheck {
    name: string;
    status: 'pass' | 'fail' | 'warn';
    message: string;
}

interface VerifyReport {
    timestamp: string;
    checks: VerifyCheck[];
    errors: number;
    warnings: number;
    passes: number;
}

/**
 * reconcileAll — storage-level data consistency check.
 *
 * Verifies that the pipeline.md file, batch state, and reports directory are
 * in a consistent state. Returns a VerifyReport compatible with the maintenance
 * CLI reporting format.
 *
 * This is distinct from reconcilePipeline() which actually moves entries from
 * Pendientes → Procesadas. reconcileAll() only checks and reports — it does
 * not modify any files unless fixMode is true.
 */
/**
 * Local archive sizes against historical claims in manifests, not live cloud objects. No
 * uploadedAt means there is no local upload claim; it does not prove a remote copy is absent.
 */
function archiveParityCheck(): VerifyCheck {
    if (!existsSync(ARCHIVES_ROOT)) {
        return { name: 'Archive backup parity', status: 'warn', message: `${ARCHIVES_ROOT} not found — no archives to compare.` };
    }
    const local: { id: string; path?: string; sizeBytes?: number }[] = [];
    const remote: { id: string; path?: string; sizeBytes?: number }[] = [];
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            if (!entry.name.endsWith('.tar.gz')) continue;
            const stat = statSync(full);
            const id = full.slice(ARCHIVES_ROOT.length + 1).replace(/\\/g, '/');
            local.push({ id, path: full, sizeBytes: stat.size });
            const manifestPath = full.replace(/\.tar\.gz$/, '.manifest.json');
            if (!existsSync(manifestPath)) continue;
            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { uploadedAt?: string; uploadedBytes?: number };
                if (manifest.uploadedAt) remote.push({ id, path: full, sizeBytes: manifest.uploadedBytes ?? stat.size });
            } catch { /* a malformed manifest has no verified backup */ }
        }
    };
    walk(ARCHIVES_ROOT);

    const parity = crossStoreCheck(local, remote);
    if (parity.mismatches.length === 0) {
        return {
            name: 'Archive backup parity',
            status: 'pass',
            message: `${parity.localCount} local archive(s), all match local upload metadata; cloud availability and restore manifests were not checked.`,
        };
    }
    const counts = parity.mismatches.reduce<Record<string, number>>((acc, m) => {
        acc[m.reason] = (acc[m.reason] ?? 0) + 1;
        return acc;
    }, {});
    const detail = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
    return {
        name: 'Archive backup parity',
        status: 'warn',
        message: `${parity.localCount} local archive(s), ${parity.remoteCount} with local upload claims: ${detail}. Cloud availability was not checked.`,
    };
}

export async function reconcileAll(fixMode: boolean = false): Promise<VerifyReport> {
    const checks: VerifyCheck[] = [];

    // Check 1: batch-state.tsv exists
    if (!existsSync(STATE_FILE)) {
        checks.push({ name: 'Batch state file', status: 'warn', message: `${STATE_FILE} not found — no batch processing history.` });
    } else {
        const done = parseBatchState(STATE_FILE);
        checks.push({
            name: 'Batch state file',
            status: 'pass',
            message: `${STATE_FILE}: ${done.size} completed/skipped entr${done.size === 1 ? 'y' : 'ies'}.`,
        });
    }

    // Check 2: pipeline.md exists
    if (!existsSync(PIPELINE_FILE)) {
        checks.push({ name: 'Pipeline file', status: 'warn', message: `${PIPELINE_FILE} not found — no pipeline configured.` });
    } else {
        const lines = readFileSync(PIPELINE_FILE, 'utf-8').split(/\r?\n/);
        let pendCount = 0, procCount = 0;
        let inPend = false, inProc = false;
        for (const line of lines) {
            if (PENDING_RE.test(line)) { inPend = true; inProc = false; continue; }
            if (PROCESSED_RE.test(line)) { inProc = true; inPend = false; continue; }
            if (SECTION_RE.test(line)) { inPend = false; inProc = false; continue; }
            if (inPend && PENDING_ITEM_RE.test(line)) pendCount++;
            if (inProc && /^- \[x\]\s+/.test(line)) procCount++;
        }
        checks.push({
            name: 'Pipeline file',
            status: 'pass',
            message: `${PIPELINE_FILE}: ${pendCount} pending, ${procCount} processed.`,
        });
    }

    // Check 3: Reports directory
    if (!existsSync(REPORTS_DIR)) {
        checks.push({ name: 'Reports directory', status: 'warn', message: `${REPORTS_DIR} not found.` });
    } else {
        const files = readdirSync(REPORTS_DIR).filter(f => f.endsWith('.md'));
        checks.push({
            name: 'Reports directory',
            status: 'pass',
            message: `${REPORTS_DIR}: ${files.length} report file${files.length === 1 ? '' : 's'}.`,
        });
    }

    // Check 4: Pending reconciliation (run reconcile in dry-run mode)
    const hasPipeline = fixMode ? trackerEntry(PIPELINE_FILE) !== undefined : existsSync(PIPELINE_FILE);
    const { result, backup } = existsSync(STATE_FILE) && hasPipeline
        ? prepareReconciliation(STATE_FILE, PIPELINE_FILE, fixMode)
        : { result: null, backup: undefined };

    if (result && result.moved.length > 0) {
        const realMoves = result.moved.filter(m => !m.dup);
        const msg = `${realMoves.length} entr${realMoves.length === 1 ? 'y' : 'ies'} pending reconciliation. Run 'tracker reconcile' to move them.`;
        checks.push({
            name: 'Pending reconciliation',
            status: 'warn',
            message: msg,
        });

        // If fixMode, auto-reconcile
        if (backup) {
            checks.push({
                name: '  Auto-fix applied',
                status: 'pass',
                message: `${PIPELINE_FILE} reconciled and updated (backup: ${backup}).`,
            });
        }
    } else {
        checks.push({
            name: 'Pending reconciliation',
            status: 'pass',
            message: 'No reconciliation needed — pipeline.md is in sync.',
        });
    }

    // Check 5: archives and their backups agree (W39 — crossStoreCheck).
    checks.push(archiveParityCheck());

    return {
        timestamp: new Date().toISOString(),
        checks,
        errors: checks.filter(c => c.status === 'fail').length,
        warnings: checks.filter(c => c.status === 'warn').length,
        passes: checks.filter(c => c.status === 'pass').length,
    };
}
