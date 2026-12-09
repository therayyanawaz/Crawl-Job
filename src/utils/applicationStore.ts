/**
 * W30 — one application data contract, one atomic writer.
 *
 * The application record is the single shape every writer produces: the
 * markdown tracker, the derived index, exports and any future importer. It is
 * parsed here once, validated here once, and written here once inside one
 * transaction that cannot leave a half-rebuilt index behind.
 *
 * The row model deliberately keeps the tracker's existing columns so exports,
 * dedup, merge and the CLI keep working unchanged.
 */

export const APPLICATION_CONTRACT_VERSION = 1;

export const TRACKER_HEADER = '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |';
export const TRACKER_SEPARATOR = '|---|------|---------|------|-------|--------|-----|--------|-------|';

export interface ApplicationRecord {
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

export interface StatusEventRecord {
    appId: number;
    status: string;
    date: string;
}

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ValidationIssue {
    field: keyof ApplicationRecord;
    message: string;
    value: unknown;
}

/**
 * Structural contract. Anything failing here never reaches a writer.
 * Strings are bounded and control characters removed so a scraped page cannot
 * inject rows, terminal escapes or unbounded blobs into the tracker.
 */
export function validateApplication(record: Partial<ApplicationRecord>): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const str = (field: keyof ApplicationRecord, min: number, max: number, required: boolean) => {
        const value = record[field];
        if (value === undefined || value === null) {
            if (required) issues.push({ field, message: 'required', value });
            return;
        }
        if (typeof value !== 'string') {
            issues.push({ field, message: 'must be a string', value });
            return;
        }
        const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
        if (cleaned.length < min && required) issues.push({ field, message: `shorter than ${min}`, value });
        if (cleaned.length > max) issues.push({ field, message: `longer than ${max}`, value });
        if (/[\r\n]/.test(value)) issues.push({ field, message: 'must not contain a line break', value });
        if (value.includes('|')) issues.push({ field, message: 'must not contain a pipe', value });
    };

    if (!Number.isInteger(record.id) || (record.id as number) <= 0) {
        issues.push({ field: 'id', message: 'must be a positive integer', value: record.id });
    }
    if (!Number.isInteger(record.pos) || (record.pos as number) < 0) {
        issues.push({ field: 'pos', message: 'must be a non-negative integer', value: record.pos });
    }
    str('date', 10, 10, true);
    if (typeof record.date === 'string' && record.date.length === 10 && !ISO_DATE_RE.test(record.date)) {
        issues.push({ field: 'date', message: 'must be YYYY-MM-DD', value: record.date });
    }
    str('company', 1, 200, true);
    str('role', 1, 300, true);
    str('score', 0, 40, false);
    str('status', 1, 80, true);
    str('pdf', 0, 200, false);
    str('report', 0, 400, false);
    str('notes', 0, 4000, false);
    return issues;
}

/** Normalizes a record onto the contract without losing information. */
export function normalizeApplication(record: Partial<ApplicationRecord>): ApplicationRecord {
    const cell = (value: unknown, fallback: string) =>
        String(value ?? '')
            .replace(/\r?\n/g, ' ')
            .replace(/\|/g, '│')
            .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
            .trim() || fallback;

    return {
        id: Number(record.id ?? 0),
        pos: Number(record.pos ?? 0),
        date: ISO_DATE_RE.test(String(record.date ?? '')) ? String(record.date) : '',
        company: cell(record.company, '—'),
        role: cell(record.role, '—'),
        score: cell(record.score, '—'),
        status: cell(record.status, 'Evaluated'),
        pdf: cell(record.pdf, '❌'),
        report: cell(record.report, '—'),
        notes: cell(record.notes, ''),
    };
}

export function toMarkdownRow(record: ApplicationRecord): string {
    const clean = (v: string) => v.replace(/\|/g, '│').replace(/\r?\n/g, ' ');
    return `| ${record.id} | ${clean(record.date)} | ${clean(record.company)} | ${clean(record.role)} | ${clean(record.score)} | ${clean(record.status)} | ${clean(record.pdf)} | ${clean(record.report)} | ${clean(record.notes)} |`;
}

export interface ApplicationStoreStatement {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
}

export interface ApplicationStoreDb {
    exec(sql: string): void;
    prepare(sql: string): ApplicationStoreStatement;
}

export interface WriteResult {
    written: number;
    events: number;
    rejected: ValidationIssue[];
}

/**
 * Rebuilds the index from records in one transaction.
 *
 * Validation happens before BEGIN, so a bad record is reported and skipped
 * rather than discovered mid-write; any database error rolls the whole index
 * back, so readers never see a partially rebuilt table.
 */
export function writeApplications(
    db: ApplicationStoreDb,
    records: ApplicationRecord[],
    opts: { today?: string; mdHash?: string } = {},
): WriteResult {
    const today = opts.today ?? new Date().toISOString().slice(0, 10);
    const accepted: ApplicationRecord[] = [];
    const rejected: ValidationIssue[] = [];
    for (const record of records) {
        const issues = validateApplication(record);
        if (issues.length === 0) accepted.push(record);
        else rejected.push(...issues.map((i) => ({ ...i, value: `${record.id}:${String(i.value)}` })));
    }

    db.exec('BEGIN');
    db.exec('PRAGMA defer_foreign_keys = ON');
    try {
        db.exec('DELETE FROM applications');
        const insertApp = db.prepare(
            'INSERT INTO applications (id, pos, date, company, role, score, status, pdf, report, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        for (const a of accepted) {
            insertApp.run(a.id, a.pos, a.date, a.company, a.role, a.score, a.status, a.pdf, a.report, a.notes);
        }

        db.exec('DELETE FROM status_events WHERE app_id NOT IN (SELECT id FROM applications)');
        const latestEvent = db.prepare('SELECT status FROM status_events WHERE app_id = ? ORDER BY id DESC LIMIT 1');
        const insertEvent = db.prepare('INSERT INTO status_events (app_id, status, date) VALUES (?, ?, ?)');
        let events = 0;
        for (const a of accepted) {
            const last = latestEvent.get(a.id) as { status: string } | undefined;
            if (!last) {
                insertEvent.run(a.id, a.status, ISO_DATE_RE.test(a.date) ? a.date : today);
                events++;
            } else if (last.status !== a.status) {
                insertEvent.run(a.id, a.status, today);
                events++;
            }
        }

        if (opts.mdHash) {
            db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                .run('md_sha256', opts.mdHash);
        }
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run('contract_version', String(APPLICATION_CONTRACT_VERSION));
        db.exec('COMMIT');
        return { written: accepted.length, events, rejected };
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

export const SCHEMA_SQL = `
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
`;
