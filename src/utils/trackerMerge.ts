/**
 * src/utils/trackerMerge.ts
 *
 * Merge batch tracker additions into applications.md.
 * Ported from career-ops/merge-tracker.mjs.
 *
 * Handles multiple TSV formats:
 * - 9-col: num\tdate\tcompany\trole\tstatus\tscore\tpdf\treport\tnotes
 * - 8-col: num\tdate\tcompany\trole\tstatus\tscore\tpdf\treport (no notes)
 * - Pipe-delimited (markdown table row): | col | col | ... |
 *
 * Dedup: report number → entry number → company + fuzzy role match.
 * If duplicate with higher score → update in-place, update report link.
 * Validates status against canonical states.
 *
 * Commands:
 *   tracker merge [--dry-run] [--verify] [--migrate]
 *
 * Environment:
 *   CRAWL_JOB_TRACKER           — path to applications.md
 *   CRAWL_JOB_ADDITIONS         — path to batch/tracker-additions directory
 *   CRAWL_JOB_TRACKER_DIR       — project root for template lookups
 */

import {
    readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync,
    existsSync, rmSync, statSync, realpathSync,
} from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute, basename, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as yaml from 'js-yaml';
import { normalizeReportLink } from './trackerLinks.js';
import { roleFuzzyMatch } from './roleMatcher.js';

// ─── Types ────────────────────────────────────────────────────────────────────

interface TrackerRow {
    num: number;
    date: string;
    company: string;
    role: string;
    location?: string;
    score: string;
    status: string;
    pdf: string;
    report: string;
    notes: string;
    raw: string;
}

interface AdditionRow {
    num: number;
    date: string;
    company: string;
    role: string;
    location?: string;
    score: string;
    status: string;
    pdf: string;
    report: string;
    notes: string;
}

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const APPS_FILE = process.env.CRAWL_JOB_TRACKER || resolve(PROJECT_ROOT, 'data', 'applications.md');
const TRACKER_DIR = dirname(APPS_FILE);
const ADDITIONS_DIR = process.env.CRAWL_JOB_ADDITIONS || resolve(PROJECT_ROOT, 'batch', 'tracker-additions');
const MERGED_DIR = join(ADDITIONS_DIR, 'merged');
const REPORTS_ROOT = basename(TRACKER_DIR) === 'data' ? dirname(TRACKER_DIR) : TRACKER_DIR;
const STATES_PATH = process.env.CRAWL_JOB_TRACKER_DIR
    ? resolve(process.env.CRAWL_JOB_TRACKER_DIR, 'templates', 'states.yml')
    : resolve(PROJECT_ROOT, 'templates', 'states.yml');

// The lock directory is deterministic per tracker path
const trackerLockHash = createHash('sha256').update(resolve(APPS_FILE)).digest('hex').slice(0, 16);
const TRACKER_LOCK_DIR = join(realpathSync(tmpdir()), `crawl-job-merge-tracker-${trackerLockHash}.lock`);

// Ensure directories exist
mkdirSync(dirname(APPS_FILE), { recursive: true });
mkdirSync(ADDITIONS_DIR, { recursive: true });

// ─── Canonical states ─────────────────────────────────────────────────────────

const CANONICAL_STATES_LOOKUP: string[] = [];

function initCanonicalStates(): void {
    if (CANONICAL_STATES_LOOKUP.length > 0) return;
    try {
        const raw = readFileSync(STATES_PATH, 'utf-8');
        const doc = yaml.load(raw) as { states?: Array<{ label?: string }> } | undefined;
        for (const s of doc?.states || []) {
            if (s?.label) CANONICAL_STATES_LOOKUP.push(s.label);
        }
    } catch {
        // Fallback if states.yml can't be loaded
    }
    // Ensure fallback if nothing was loaded
    if (CANONICAL_STATES_LOOKUP.length === 0) {
        CANONICAL_STATES_LOOKUP.push(
            'Evaluated', 'Applied', 'Responded', 'Interview',
            'Offer', 'Rejected', 'Discarded', 'SKIP',
        );
    }
}

// ─── Status normalization (used within merge only) ────────────────────────────

const STATUS_ALIASES: Record<string, string> = {
    'evaluada': 'Evaluated', 'condicional': 'Evaluated', 'hold': 'Evaluated',
    'evaluar': 'Evaluated', 'verificar': 'Evaluated',
    'aplicado': 'Applied', 'enviada': 'Applied', 'aplicada': 'Applied',
    'applied': 'Applied', 'sent': 'Applied',
    'respondido': 'Responded',
    'entrevista': 'Interview',
    'oferta': 'Offer',
    'rechazado': 'Rejected', 'rechazada': 'Rejected',
    'descartado': 'Discarded', 'descartada': 'Discarded', 'cerrada': 'Discarded',
    'cancelada': 'Discarded',
    'no aplicar': 'SKIP', 'no_aplicar': 'SKIP', 'skip': 'SKIP', 'monitor': 'SKIP',
    'geo blocker': 'SKIP',
};

function validateStatus(status: string): string {
    const clean = status.replace(/\*\*/g, '').replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '').trim();
    const lower = clean.toLowerCase();

    initCanonicalStates();
    for (const valid of CANONICAL_STATES_LOOKUP) {
        if (valid.toLowerCase() === lower) return valid;
    }

    // Aliases
    if (STATUS_ALIASES[lower]) return STATUS_ALIASES[lower];

    // DUPLICADO/Repost → Discarded
    if (/^(duplicado|dup|repost)/i.test(lower)) return 'Discarded';

    console.warn(`⚠️  Non-canonical status "${status}" → defaulting to "Evaluated"`);
    return 'Evaluated';
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function normalizeCompany(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function extractReportNum(reportStr: string): number | null {
    const m = reportStr.match(/\[(\d+)\]/);
    return m ? parseInt(m[1], 10) : null;
}

function parseScore(s: string): number {
    const m = s.replace(/\*\*/g, '').match(/([\d.]+)/);
    return m ? parseFloat(m[1]) : 0;
}

// ─── Column layout detection ──────────────────────────────────────────────────

const LEGACY_COLMAP: Record<string, number> = {
    num: 1, date: 2, company: 3, role: 4, score: 5, status: 6, pdf: 7, report: 8, notes: 9,
};
let COLMAP: Record<string, number> = { ...LEGACY_COLMAP };

const HEADER_ALIASES: Record<string, string> = {
    '#': 'num', 'num': 'num', 'date': 'date', 'company': 'company', 'empresa': 'company',
    'role': 'role', 'puesto': 'role', 'location': 'location', 'score': 'score',
    'status': 'status', 'pdf': 'pdf', 'report': 'report', 'notes': 'notes',
};

function detectColumns(lines: string[]): Record<string, number> | null {
    for (const line of lines) {
        if (!line.startsWith('|')) continue;
        const cells = line.split('|').map(s => s.trim().toLowerCase());
        if (!cells.includes('company') || !cells.includes('role')) continue;
        const map: Record<string, number> = {};
        cells.forEach((c, i) => { if (HEADER_ALIASES[c] != null) map[HEADER_ALIASES[c]] = i; });
        if (['num', 'company', 'role', 'score', 'status'].every(k => map[k] != null)) return map;
    }
    return null;
}

function buildRow(o: Record<string, unknown>): string {
    if (COLMAP.location != null) {
        return `| ${o.num} | ${o.date} | ${o.company} | ${o.role} | ${o.location || '—'} | ${o.score} | ${o.status} | ${o.pdf} | ${o.report} | ${o.notes} |`;
    }
    return `| ${o.num} | ${o.date} | ${o.company} | ${o.role} | ${o.score} | ${o.status} | ${o.pdf} | ${o.report} | ${o.notes} |`;
}

// ─── Parse applications.md ────────────────────────────────────────────────────

function parseAppLine(line: string): TrackerRow | null {
    const parts = line.split('|').map(s => s.trim());
    const maxIdx = Math.max(...Object.values(COLMAP));
    if (parts.length <= maxIdx) return null;
    const num = parseInt(parts[COLMAP.num], 10);
    if (isNaN(num) || num === 0) return null;
    return {
        num,
        date: parts[COLMAP.date],
        company: parts[COLMAP.company],
        role: parts[COLMAP.role],
        location: COLMAP.location != null ? parts[COLMAP.location] : undefined,
        score: parts[COLMAP.score],
        status: parts[COLMAP.status],
        pdf: parts[COLMAP.pdf],
        report: parts[COLMAP.report],
        notes: COLMAP.notes != null ? (parts[COLMAP.notes] || '') : '',
        raw: line,
    };
}

// ─── Parse TSV content ───────────────────────────────────────────────────────

function parseTsvContent(content: string, filename: string): AdditionRow | null {
    content = content.trim();
    if (!content) return null;

    let parts: string[];
    let addition: Partial<AdditionRow>;

    if (content.startsWith('|')) {
        parts = content.split('|').map(s => s.trim()).filter(Boolean);
        if (parts.length < 8) {
            console.warn(`⚠️  Skipping malformed pipe-delimited ${filename}: ${parts.length} fields`);
            return null;
        }
        addition = {
            num: parseInt(parts[0], 10),
            date: parts[1],
            company: parts[2],
            role: parts[3],
            score: parts[4],
            status: validateStatus(parts[5]),
            pdf: parts[6],
            report: parts[7],
            notes: parts[8] || '',
            location: (parts[9] || '').trim(),
        };
    } else {
        parts = content.split('\t');
        if (parts.length < 8) {
            console.warn(`⚠️  Skipping malformed TSV ${filename}: ${parts.length} fields`);
            return null;
        }

        // Detect column order: some TSVs have (status, score), others have (score, status)
        const col4 = parts[4].trim();
        const col5 = parts[5].trim();
        const col4ScoreLike = /^\d+\.?\d*\/5$/.test(col4) || col4 === 'N/A' || col4 === 'DUP';
        const col5ScoreLike = /^\d+\.?\d*\/5$/.test(col5) || col5 === 'N/A' || col5 === 'DUP';
        const col4StatusLike = /^(evaluated|applied|responded|interview|offer|rejected|discarded|skip|evaluada|aplicado|respondido|entrevista|oferta|rechazado|descartado|no aplicar|cerrada|duplicado|repost|condicional|hold|monitor)/i.test(col4);
        const col5StatusLike = /^(evaluated|applied|responded|interview|offer|rejected|discarded|skip|evaluada|aplicado|respondido|entrevista|oferta|rechazado|descartado|no aplicar|cerrada|duplicado|repost|condicional|hold|monitor)/i.test(col5);

        let statusCol: string, scoreCol: string;
        if (col4StatusLike && !col4ScoreLike) {
            statusCol = col4; scoreCol = col5;
        } else if (col4ScoreLike && col5StatusLike) {
            statusCol = col5; scoreCol = col4;
        } else if (col5ScoreLike && !col4ScoreLike) {
            statusCol = col4; scoreCol = col5;
        } else {
            statusCol = col4; scoreCol = col5;
        }

        addition = {
            num: parseInt(parts[0], 10),
            date: parts[1],
            company: parts[2],
            role: parts[3],
            status: validateStatus(statusCol),
            score: scoreCol,
            pdf: parts[6],
            report: parts[7],
            notes: parts[8] || '',
            location: (parts[9] || '').trim(),
        };
    }

    if (isNaN(addition.num!) || addition.num === 0) {
        console.warn(`⚠️  Skipping ${filename}: invalid entry number`);
        return null;
    }

    return addition as AdditionRow;
}

// ─── Atomic file write ───────────────────────────────────────────────────────

function writeFileAtomic(path: string, content: string): void {
    const tmpPath = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
    try {
        writeFileSync(tmpPath, content);
        renameSync(tmpPath, path);
    } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
    }
}

// ─── Report link normalization wrapper ────────────────────────────────────────

function normalizeReportLinkForTracker(reportField: string): string {
    return normalizeReportLink(reportField, TRACKER_DIR, REPORTS_ROOT);
}

// ─── File locking ────────────────────────────────────────────────────────────

function processIsAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err: any) {
        return err?.code === 'EPERM';
    }
}

interface LockHandle {
    attempts: number;
    waitMs: number;
    staleRecovered: boolean;
    release: () => void;
}

async function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

interface LockOptions {
    timeoutMs?: number;
    retryMs?: number;
    staleMs?: number;
}

async function acquireLock(lockDir: string, options: LockOptions = {}): Promise<LockHandle> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const retryMs = options.retryMs ?? 75;
    const staleMs = options.staleMs ?? 10 * 60_000;
    const token = randomUUID();
    const startedAt = Date.now();
    let attempts = 0;
    let staleRecovered = false;

    while (Date.now() - startedAt < timeoutMs) {
        attempts++;
        try {
            mkdirSync(lockDir);
            writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({
                pid: process.pid,
                token,
                started_at: new Date().toISOString(),
                tracker: APPS_FILE,
            }, null, 2));

            let released = false;
            return {
                attempts,
                waitMs: Date.now() - startedAt,
                staleRecovered,
                release() {
                    if (released) return;
                    released = true;
                    try {
                        const owner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf-8'));
                        if (owner.token === token) {
                            rmSync(lockDir, { recursive: true, force: true });
                        }
                    } catch { /* already gone */ }
                },
            };
        } catch (err: any) {
            if (err?.code !== 'EEXIST') throw err;

            // Check for stale lock recovery
            const recoverGuardDir = `${lockDir}.recover`;
            let hasGuard = false;
            try {
                mkdirSync(recoverGuardDir);
                hasGuard = true;
            } catch { /* another process checking */ }

            if (hasGuard) {
                try {
                    let canRecover = false;
                    try {
                        const owner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf-8'));
                        canRecover = !processIsAlive(owner.pid);
                    } catch {
                        try {
                            canRecover = Date.now() - statSync(lockDir).mtimeMs > staleMs;
                        } catch { canRecover = true; }
                    }
                    if (canRecover) {
                        rmSync(lockDir, { recursive: true, force: true });
                        staleRecovered = true;
                        continue;
                    }
                } finally {
                    rmSync(recoverGuardDir, { recursive: true, force: true });
                }
            }

            await sleep(retryMs);
        }
    }

    throw new Error(`Timed out waiting for tracker merge lock at ${lockDir}`);
}

// ─── Main merge logic ─────────────────────────────────────────────────────────

export async function mergeTrackerAdditions(args: string[] = []): Promise<void> {
    const DRY_RUN = args.includes('--dry-run');
    const VERIFY = args.includes('--verify');
    const MIGRATE = args.includes('--migrate');

    // Acquire lock
    const lock = await acquireLock(TRACKER_LOCK_DIR, {
        timeoutMs: Number(process.env.CRAWL_JOB_LOCK_TIMEOUT_MS) || 60_000,
        retryMs: Number(process.env.CRAWL_JOB_LOCK_RETRY_MS) || 75,
        staleMs: Number(process.env.CRAWL_JOB_LOCK_STALE_MS) || 10 * 60_000,
    });
    process.once('exit', () => lock.release());
    if (lock.waitMs > 0 || lock.staleRecovered) {
        console.log(`🔒 Tracker merge lock acquired (wait_ms=${lock.waitMs} | attempts=${lock.attempts} | stale_recovered=${lock.staleRecovered})`);
    }

    initCanonicalStates();

    // Read applications.md
    if (!existsSync(APPS_FILE)) {
        console.log('No applications.md found. Nothing to merge into.');
        return;
    }
    const appContent = readFileSync(APPS_FILE, 'utf-8');

    // --migrate flag: rewrite report links to be relative to tracker dir
    if (MIGRATE) {
        const appLines = appContent.split('\n');
        const migrated = appLines.map(line => line.startsWith('|') ? normalizeReportLinkForTracker(line) : line);
        const changed = migrated.filter((l, i) => l !== appLines[i]).length;

        if (DRY_RUN) {
            console.log(`🔎 Migration (dry-run): ${changed} row(s) would be rewritten in ${basename(APPS_FILE)}`);
        } else {
            writeFileAtomic(APPS_FILE, migrated.join('\n'));
            console.log(`✅ Migration: rewrote ${changed} report link(s) in ${basename(APPS_FILE)}`);
        }
        return;
    }

    const appLines = appContent.split('\n');

    // Detect column layout
    COLMAP = detectColumns(appLines) || { ...LEGACY_COLMAP };
    if (COLMAP.location != null) console.log('🧭 Detected Location column.');

    // Parse existing entries
    const existingApps: TrackerRow[] = [];
    let maxNum = 0;
    for (const line of appLines) {
        if (line.startsWith('|') && !line.includes('---') && !line.includes('Empresa')) {
            const app = parseAppLine(line);
            if (app) {
                existingApps.push(app);
                if (app.num > maxNum) maxNum = app.num;
            }
        }
    }
    console.log(`📊 Existing: ${existingApps.length} entries, max #${maxNum}`);

    // Read tracker additions
    if (!existsSync(ADDITIONS_DIR)) {
        console.log('No tracker-additions directory found.');
        return;
    }

    const tsvFiles = readdirSync(ADDITIONS_DIR).filter(f => f.endsWith('.tsv'));
    if (tsvFiles.length === 0) {
        console.log('✅ No pending additions to merge.');
        return;
    }

    // Sort numerically for deterministic processing
    tsvFiles.sort((a, b) => {
        const numA = parseInt(a.replace(/\D/g, ''), 10) || 0;
        const numB = parseInt(b.replace(/\D/g, ''), 10) || 0;
        return numA - numB;
    });
    console.log(`📥 Found ${tsvFiles.length} pending additions`);

    let added = 0;
    let updated = 0;
    let skipped = 0;
    const newLines: string[] = [];

    for (const file of tsvFiles) {
        const content = readFileSync(join(ADDITIONS_DIR, file), 'utf-8').trim();
        const addition = parseTsvContent(content, file);
        if (!addition) { skipped++; continue; }

        // Normalize the report link relative to the tracker file's directory
        addition.report = normalizeReportLinkForTracker(addition.report);

        // Check for duplicate:
        // 1. Report number match (requires same company)
        // 2. Entry number match (requires same company)
        // 3. Company + fuzzy role match
        const reportNum = extractReportNum(addition.report);
        let duplicate: TrackerRow | null = null;

        if (reportNum) {
            const normCompany = normalizeCompany(addition.company);
            duplicate = existingApps.find(app => {
                const existingReportNum = extractReportNum(app.report);
                return existingReportNum === reportNum && normalizeCompany(app.company) === normCompany;
            }) || null;
        }

        if (!duplicate) {
            const normCompany = normalizeCompany(addition.company);
            duplicate = existingApps.find(app =>
                app.num === addition.num && normalizeCompany(app.company) === normCompany
            ) || null;
        }

        if (!duplicate) {
            const normCompany = normalizeCompany(addition.company);
            duplicate = existingApps.find(app => {
                if (normalizeCompany(app.company) !== normCompany) return false;
                return roleFuzzyMatch(addition.role, app.role);
            }) || null;
        }

        if (duplicate) {
            const newScore = parseScore(addition.score);
            const oldScore = parseScore(duplicate.score);

            if (newScore > oldScore) {
                console.log(`🔄 Update: #${duplicate.num} ${addition.company} — ${addition.role} (${oldScore}→${newScore})`);
                const lineIdx = appLines.indexOf(duplicate.raw);
                if (lineIdx >= 0) {
                    const updatedLine = buildRow({
                        num: duplicate.num,
                        date: addition.date,
                        company: addition.company,
                        role: addition.role,
                        location: addition.location || duplicate.location || '—',
                        score: addition.score,
                        status: duplicate.status,
                        pdf: duplicate.pdf,
                        report: addition.report,
                        notes: `Re-eval ${addition.date} (${oldScore}→${newScore}). ${addition.notes}`,
                    });
                    appLines[lineIdx] = updatedLine;
                    updated++;
                }
            } else {
                console.log(`⏭️  Skip: ${addition.company} — ${addition.role} (existing #${duplicate.num} ${oldScore} >= new ${newScore})`);
                skipped++;
            }
        } else {
            const entryNum = addition.num > maxNum ? addition.num : ++maxNum;
            if (addition.num > maxNum) maxNum = addition.num;

            const newLine = buildRow({
                num: entryNum,
                date: addition.date,
                company: addition.company,
                role: addition.role,
                location: addition.location || '—',
                score: addition.score,
                status: addition.status,
                pdf: addition.pdf,
                report: addition.report,
                notes: addition.notes,
            });
            newLines.push(newLine);
            added++;
            console.log(`➕ Add #${entryNum}: ${addition.company} — ${addition.role} (${addition.score})`);
        }
    }

    // Insert new lines after the header separator
    if (newLines.length > 0) {
        let insertIdx = -1;
        for (let i = 0; i < appLines.length; i++) {
            if (appLines[i].includes('---') && appLines[i].startsWith('|')) {
                insertIdx = i + 1;
                break;
            }
        }
        if (insertIdx >= 0) {
            appLines.splice(insertIdx, 0, ...newLines);
        }
    }

    // Write back
    if (!DRY_RUN) {
        writeFileAtomic(APPS_FILE, appLines.join('\n'));

        // Move processed files to merged/
        if (!existsSync(MERGED_DIR)) mkdirSync(MERGED_DIR, { recursive: true });
        for (const file of tsvFiles) {
            renameSync(join(ADDITIONS_DIR, file), join(MERGED_DIR, file));
        }
        console.log(`\n✅ Moved ${tsvFiles.length} TSVs to merged/`);
    }

    console.log(`\n📊 Summary: +${added} added, 🔄${updated} updated, ⏭️${skipped} skipped`);
    if (DRY_RUN) console.log('(dry-run — no changes written)');

    // Run verification if requested
    if (VERIFY && !DRY_RUN) {
        console.log('\n--- Running verification ---');
        const pipelinePath = join(PROJECT_ROOT, 'src/utils/pipeline.ts');
        if (existsSync(pipelinePath)) {
            // Re-sync the index after merge
            const { syncTracker } = await import('./applicationTracker.js');
            await syncTracker();
        }
    }
}
