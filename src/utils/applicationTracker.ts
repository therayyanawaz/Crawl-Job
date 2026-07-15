/**
 * src/utils/applicationTracker.ts
 *
 * Application tracker — SQLite-derived index for the applications tracker.
 * Ported from career-ops/tracker.mjs.
 *
 * data/applications.md stays the source of truth. The SQLite DB is a derived
 * index, built and rebuilt from the markdown — safe to delete at any time, it
 * regenerates on the next sync.
 *
 * Uses node:sqlite (built into Node >= 22.5).
 *
 * Commands:
 *   tracker sync [--check]           # (re)build applications.db from applications.md
 *   tracker query [--status X] [...] # Query the index
 *   tracker history --id N           # Show status transition history
 *   tracker export [--out FILE]      # Inverse: index → canonical markdown
 *
 * Environment:
 *   CRAWL_JOB_TRACKER      — path to applications.md (default: data/applications.md)
 *   CRAWL_JOB_TRACKER_DB   — path to SQLite DB (default: applications.md → .db)
 *   CRAWL_JOB_TRACKER_DIR  — project root for template lookups (default: process.cwd())
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as yaml from 'js-yaml';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const MD_PATH = process.env.CRAWL_JOB_TRACKER || resolve(PROJECT_ROOT, 'data', 'applications.md');
const DB_PATH = process.env.CRAWL_JOB_TRACKER_DB
    || (MD_PATH.endsWith('.md') ? MD_PATH.slice(0, -3) + '.db' : MD_PATH + '.db');
const STATES_PATH = resolve(PROJECT_ROOT, 'templates', 'states.yml');

// Guard: SQLite must never open the source of truth itself
if (resolve(MD_PATH) === resolve(DB_PATH)) {
    console.error(`Error: DB path must differ from the markdown path (${MD_PATH}).`);
    process.exit(1);
}

const HEADER = '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |';
const SEPARATOR = '|---|------|---------|------|-------|--------|-----|--------|-------|';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TrackerApp {
    id: number;
    pos: number;
    date: string;
    company: string;
    role: string;
    score: string;
    status: string;
    pdf: string;
    report: string;
    notes: string;
}

export interface StatusEvent {
    id: number;
    app_id: number;
    status: string;
    date: string;
}

export interface Diagnostics {
    mojibake: number;
    scoreInStatus: number;
    unknownStatus: number;
    badId: number;
    badDate: number;
    strayPipes: number;
}

export interface StateDefinition {
    id: string;
    label: string;
    aliases: string[];
    description: string;
}

export interface CanonicalStates {
    byKey: Map<string, string>;  // lowercased label/alias → canonical label
    labels: string[];
}

// ─── node:sqlite loading ────────────────────────────────────────────────────

type DatabaseSyncType = new (path: string, options?: { open?: boolean }) => {
    exec(sql: string): void;
    prepare(sql: string): {
        run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
        get(...params: unknown[]): Record<string, unknown> | undefined;
        all(...params: unknown[]): Record<string, unknown>[];
    };
    close(): void;
};

async function loadSqlite(): Promise<DatabaseSyncType> {
    // Silence the experimental warning for node:sqlite
    const origEmit = process.emitWarning;
    process.emitWarning = (warning: any, ...args: any[]) => {
        const text = typeof warning === 'string' ? warning : warning?.message || '';
        if (text.includes('SQLite is an experimental feature')) return;
        return origEmit.call(process, warning, ...args);
    };
    try {
        const { DatabaseSync } = await import('node:sqlite');
        return DatabaseSync as unknown as DatabaseSyncType;
    } catch {
        console.error(`Error: node:sqlite is not available. Needs Node >= 22.5 (current: ${process.version}).`);
        console.error('The markdown tracker keeps working without it — the index is optional.');
        process.exit(1);
    } finally {
        process.emitWarning = origEmit;
    }
}

function openDb(DatabaseSync: DatabaseSyncType): InstanceType<DatabaseSyncType> {
    mkdirSync(dirname(DB_PATH) || '.', { recursive: true });
    const db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`
        CREATE TABLE IF NOT EXISTS applications (
            id      INTEGER PRIMARY KEY,
            pos     INTEGER NOT NULL,
            date    TEXT NOT NULL,
            company TEXT NOT NULL,
            role    TEXT NOT NULL,
            score   TEXT NOT NULL DEFAULT '—',
            status  TEXT NOT NULL,
            pdf     TEXT NOT NULL DEFAULT '❌',
            report  TEXT NOT NULL DEFAULT '—',
            notes   TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS status_events (
            id     INTEGER PRIMARY KEY AUTOINCREMENT,
            app_id INTEGER NOT NULL REFERENCES applications(id),
            status TEXT NOT NULL,
            date   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_apps_status ON applications(status);
        CREATE INDEX IF NOT EXISTS idx_apps_company ON applications(company);
        CREATE INDEX IF NOT EXISTS idx_events_app ON status_events(app_id);
    `);
    return db;
}

// ─── Canonical states (templates/states.yml is the source of truth) ─────────

export function loadStates(): CanonicalStates {
    if (!existsSync(STATES_PATH)) {
        console.error(`Error: ${STATES_PATH} not found — cannot validate statuses. Run from the project root.`);
        process.exit(1);
    }
    const doc = yaml.load(readFileSync(STATES_PATH, 'utf-8')) as { states?: StateDefinition[] } | undefined;
    const byKey = new Map<string, string>();
    const labels: string[] = [];
    for (const s of doc?.states || []) {
        if (!s?.label) continue;
        labels.push(s.label);
        byKey.set(s.label.toLowerCase(), s.label);
        if (s.id) byKey.set(String(s.id).toLowerCase(), s.label);
        for (const alias of s.aliases || []) byKey.set(String(alias).toLowerCase(), s.label);
    }
    return { byKey, labels };
}

// Strip markdown bold, trailing dates, and surrounding noise, then resolve
// against canonical labels/aliases. Returns the canonical label or null.
function normalizeStatus(raw: string | null | undefined, states: CanonicalStates): string | null {
    if (!raw) return null;
    const cleaned = String(raw)
        .replace(/\*\*/g, '')
        .replace(/\(?\d{4}-\d{2}-\d{2}\)?/g, '')
        .trim()
        .toLowerCase();
    return states.byKey.get(cleaned) || null;
}

const SCORE_RE = /^\*{0,2}(\d(?:\.\d)?\/5)\*{0,2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Mojibake left by a UTF-8 → GBK → UTF-8 round trip: an em-dash cell becomes
// "鈥?" / "鈥" variants. Only short placeholder cells are repaired.
function repairPlaceholder(cell: string): string {
    if (/^鈥.{0,2}$/.test(cell) || cell === '') return '—';
    return cell;
}

// ─── Markdown parsing ────────────────────────────────────────────────────────

function parseMarkdownRows(text: string, diag: Diagnostics): string[][] {
    const rows: string[][] = [];
    for (const line of text.split('\n')) {
        if (!line.trim().startsWith('|')) continue;
        let cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        if (cells.length < 2) continue;
        if (cells[0] === '#' || /^[-: ]*$/.test(cells.join(''))) continue; // header / separator
        if (cells.length > 9) {
            cells = [...cells.slice(0, 8), cells.slice(8).join(' | ')]; // stray pipes → notes
            diag.strayPipes++;
        }
        while (cells.length < 9) cells.push('');
        rows.push(cells);
    }
    return rows;
}

// Parse + normalize the markdown into index-ready rows.
function parseTracker(states: CanonicalStates): { apps: TrackerApp[]; diag: Diagnostics } {
    const diag: Diagnostics = { mojibake: 0, scoreInStatus: 0, unknownStatus: 0, badId: 0, badDate: 0, strayPipes: 0 };
    const rows = parseMarkdownRows(readFileSync(MD_PATH, 'utf-8'), diag);

    const usedIds = new Set<number>();
    let maxId = 0;
    const apps: TrackerApp[] = [];

    for (const cells of rows) {
        let [idRaw, date, company, role, score, status, pdf, report, notes] = cells;

        const before = [score, pdf, report].join('|');
        score = repairPlaceholder(score);
        pdf = repairPlaceholder(pdf);
        report = repairPlaceholder(report);
        if ([score, pdf, report].join('|') !== before) diag.mojibake++;

        // Score sitting in the status column (column drift)
        const scoreInStatus = status.match(SCORE_RE);
        if (scoreInStatus) {
            if (!SCORE_RE.test(score)) score = scoreInStatus[1];
            status = 'Evaluated';
            diag.scoreInStatus++;
        }

        const canonical = normalizeStatus(status, states);
        if (!canonical) {
            notes = notes
                ? `${notes} [sync: original status "${status}"]`
                : `[sync: original status "${status}"]`;
            status = 'Evaluated';
            diag.unknownStatus++;
        } else {
            status = canonical;
        }

        let id = parseInt(idRaw, 10);
        if (!Number.isInteger(id) || id <= 0 || usedIds.has(id)) {
            id = 0; // assign after the pass, once maxId is known
            diag.badId++;
        } else {
            usedIds.add(id);
            if (id > maxId) maxId = id;
        }

        if (!DATE_RE.test(date)) diag.badDate++;

        apps.push({ id, pos: apps.length, date, company, role, score: score || '—', status, pdf: pdf || '❌', report: report || '—', notes });
    }

    for (const app of apps) {
        if (app.id === 0) app.id = ++maxId;
    }

    return { apps, diag };
}

function mdHash(): string {
    return createHash('sha256').update(readFileSync(MD_PATH)).digest('hex');
}

// ─── Sync (markdown → derived index) ────────────────────────────────────────

function reportDiagnostics(diag: Diagnostics): number {
    const total = Object.values(diag).reduce((a, b) => a + b, 0);
    if (total === 0) {
        console.error('No corruption detected — index matches the markdown cleanly.');
        return 0;
    }
    console.error(`Corruption detected in ${MD_PATH} (normalized in the index only — the markdown is untouched):`);
    if (diag.mojibake) console.error(`  ${diag.mojibake} mojibake placeholder cell(s)`);
    if (diag.scoreInStatus) console.error(`  ${diag.scoreInStatus} score(s) sitting in the status column`);
    if (diag.unknownStatus) console.error(`  ${diag.unknownStatus} non-canonical status(es), indexed as Evaluated (original kept in notes)`);
    if (diag.badId) console.error(`  ${diag.badId} missing/duplicate id(s), reassigned in the index`);
    if (diag.badDate) console.error(`  ${diag.badDate} malformed date(s), kept as-is`);
    if (diag.strayPipes) console.error(`  ${diag.strayPipes} row(s) with stray pipes, folded into notes`);
    console.error('Fix at the source with `npm run tracker:dedup` / `npm run tracker:merge`, then re-sync.');
    return total;
}

function syncIndex(db: InstanceType<DatabaseSyncType>, states: CanonicalStates): { apps: TrackerApp[]; diag: Diagnostics } {
    const { apps, diag } = parseTracker(states);
    const today = new Date().toISOString().slice(0, 10);

    db.exec('BEGIN');
    db.exec('PRAGMA defer_foreign_keys = ON');
    try {
        db.exec('DELETE FROM applications');
        const insertApp = db.prepare('INSERT INTO applications (id, pos, date, company, role, score, status, pdf, report, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const a of apps) insertApp.run(a.id, a.pos, a.date, a.company, a.role, a.score, a.status, a.pdf, a.report, a.notes);

        // Status history: events persist across rebuilds, keyed by id
        db.exec('DELETE FROM status_events WHERE app_id NOT IN (SELECT id FROM applications)');
        const latestEvent = db.prepare('SELECT status FROM status_events WHERE app_id = ? ORDER BY id DESC LIMIT 1');
        const insertEvent = db.prepare('INSERT INTO status_events (app_id, status, date) VALUES (?, ?, ?)');
        for (const a of apps) {
            const last = latestEvent.get(a.id) as { status: string } | undefined;
            if (!last) insertEvent.run(a.id, a.status, DATE_RE.test(a.date) ? a.date : today);
            else if (last.status !== a.status) insertEvent.run(a.id, a.status, today);
        }

        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run('md_sha256', mdHash());
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
    return { apps, diag };
}

// ─── Sync command ────────────────────────────────────────────────────────────

export async function syncTracker(args: string[] = []): Promise<void> {
    if (!existsSync(MD_PATH)) {
        console.error(`Error: ${MD_PATH} not found — nothing to index.`);
        process.exit(1);
    }
    const states = loadStates();

    if (args.includes('--check')) {
        const { apps, diag } = parseTracker(states);
        console.error(`Parsed ${apps.length} data rows from ${MD_PATH}`);
        const issues = reportDiagnostics(diag);
        console.error('(--check — no index written)');
        process.exit(issues > 0 ? 1 : 0);
    }

    const DatabaseSync = await loadSqlite();
    const db = openDb(DatabaseSync);
    const { apps, diag } = syncIndex(db, states);
    console.error(`Indexed ${apps.length} applications from ${MD_PATH} into ${DB_PATH}`);
    reportDiagnostics(diag);
}

// ─── Freshness guard ─────────────────────────────────────────────────────────

function ensureFresh(db: InstanceType<DatabaseSyncType>, states: CanonicalStates): void {
    if (!existsSync(MD_PATH)) {
        console.error(`Error: ${MD_PATH} not found — the index has no source of truth to read from.`);
        process.exit(1);
    }
    const synced = db.prepare('SELECT value FROM meta WHERE key = ?').get('md_sha256') as { value: string } | undefined;
    if (synced && synced.value === mdHash()) return;
    console.error(`(index stale — resyncing from ${MD_PATH})`);
    syncIndex(db, states);
}

// ─── Query helpers ───────────────────────────────────────────────────────────

function flagValue(args: string[], flag: string): string | null {
    const idx = args.indexOf(flag);
    if (idx !== -1 && args[idx + 1] !== undefined && !args[idx + 1].startsWith('--')) return args[idx + 1];
    const kv = args.find(a => a.startsWith(flag + '='));
    return kv ? kv.split('=').slice(1).join('=') : null;
}

function rowToMarkdown(r: Record<string, unknown>): string {
    const clean = (v: unknown) => String(v ?? '').replace(/\|/g, '│').replace(/\r?\n/g, ' ');
    return `| ${r.id} | ${clean(r.date)} | ${clean(r.company)} | ${clean(r.role)} | ${clean(r.score)} | ${clean(r.status)} | ${clean(r.pdf)} | ${clean(r.report)} | ${clean(r.notes)} |`;
}

// ─── Query command ───────────────────────────────────────────────────────────

export async function queryTracker(args: string[] = []): Promise<void> {
    const DatabaseSync = await loadSqlite();
    const db = openDb(DatabaseSync);
    const states = loadStates();
    ensureFresh(db, states);

    const where: string[] = [];
    const params: unknown[] = [];
    const status = flagValue(args, '--status');
    if (status) {
        const canonical = normalizeStatus(status, states);
        if (!canonical) {
            console.error(`Error: unknown status "${status}". Canonical: ${states.labels.join(', ')}`);
            process.exit(1);
        }
        where.push('status = ?');
        params.push(canonical);
    }
    const company = flagValue(args, '--company');
    if (company) { where.push('company LIKE ?'); params.push(`%${company}%`); }
    const role = flagValue(args, '--role');
    if (role) { where.push('role LIKE ?'); params.push(`%${role}%`); }
    const since = flagValue(args, '--since');
    if (since) {
        if (!DATE_RE.test(since)) { console.error('Error: --since must be YYYY-MM-DD'); process.exit(1); }
        where.push('date >= ?');
        params.push(since);
    }
    const id = flagValue(args, '--id');
    if (id) { where.push('id = ?'); params.push(parseInt(id, 10)); }

    let sql = 'SELECT id, date, company, role, score, status, pdf, report, notes FROM applications'
        + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY id DESC';
    const limit = parseInt(flagValue(args, '--limit') || '0', 10);
    if (limit > 0) { sql += ' LIMIT ?'; params.push(limit); }

    const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
    if (args.includes('--json')) {
        console.log(JSON.stringify(rows, null, 2));
    } else {
        console.log(HEADER);
        console.log(SEPARATOR);
        for (const r of rows) console.log(rowToMarkdown(r));
        console.error(`\n${rows.length} row(s)`);
    }
}

// ─── History command ─────────────────────────────────────────────────────────

export async function historyTracker(args: string[] = []): Promise<void> {
    const DatabaseSync = await loadSqlite();
    const db = openDb(DatabaseSync);
    ensureFresh(db, loadStates());
    const id = parseInt(flagValue(args, '--id') || '', 10);
    if (!Number.isInteger(id)) { console.error('Error: history requires --id N'); process.exit(1); }
    const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(id) as TrackerApp | undefined;
    if (!app) { console.error(`Error: no application with id ${id}`); process.exit(1); }
    console.log(`#${app.id} ${app.company} — ${app.role}`);
    const events = db.prepare('SELECT status, date FROM status_events WHERE app_id = ? ORDER BY id').all(id) as unknown as StatusEvent[];
    for (const e of events) {
        console.log(`  ${e.date}  ${e.status}`);
    }
}

// ─── Export command (index → canonical markdown) ────────────────────────────

export async function exportTracker(args: string[] = []): Promise<void> {
    const DatabaseSync = await loadSqlite();
    const db = openDb(DatabaseSync);
    ensureFresh(db, loadStates());
    const rows = db.prepare('SELECT * FROM applications ORDER BY pos').all() as Record<string, unknown>[];
    const out = [
        '# Applications Tracker',
        '',
        HEADER,
        SEPARATOR,
        ...rows.map(rowToMarkdown),
        '',
    ].join('\n');

    const outPath = flagValue(args, '--out');
    if (!outPath) {
        process.stdout.write(out);
        return;
    }
    if (existsSync(outPath) && statSync(outPath).isDirectory()) {
        console.error(`Error: --out ${outPath} is a directory — pass a file path.`);
        process.exit(1);
    }
    mkdirSync(dirname(outPath) || '.', { recursive: true });
    if (existsSync(outPath)) {
        copyFileSync(outPath, outPath + '.bak');
        console.error(`Existing ${outPath} backed up to ${outPath}.bak`);
    }
    writeFileSync(outPath, out, 'utf-8');
    console.error(`Exported ${rows.length} applications to ${outPath}`);
}

// ─── CLI entry point (called from pipeline.ts) ───────────────────────────────
// No automatic main() execution here — CLI dispatch is handled by pipeline.ts
// via the 'tracker' command.
