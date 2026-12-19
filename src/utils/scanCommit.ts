/**
 * Recoverable, single-writer save for a reverse ATS scan. Each file is
 * replaced atomically; a pending batch lets the next run finish a partial
 * save without refetching postings or losing the original scan date.
 */

import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const PIPELINE_ROW = /^- \[[ x]\]\s+(\S+)\s+\|\s*(.*?)\s+\|\s*(.*)$/;

export interface PipelineRow { url: string; company: string; role: string; }

export function parsePipelineRows(content: string): PipelineRow[] {
    const rows: PipelineRow[] = [];
    for (const line of content.split(/\r?\n/)) {
        const m = line.trim().match(PIPELINE_ROW);
        if (m) rows.push({ url: m[1], company: m[2], role: m[3] });
    }
    return rows;
}

function cell(value: string | null | undefined): string {
    return String(value ?? '').replace(/[|\t\r\n]+/g, ' ').trim();
}

export function pipelineLine(offer: { url: string; company?: string | null; title: string }): string {
    return `- [ ] ${offer.url} | ${cell(offer.company) || 'Unknown Company'} | ${cell(offer.title)}`;
}

/**
 * Returns only the offers that are genuinely new for this pipeline file.
 */
export function newOffersForPipeline<T extends { url: string }>(
    offers: T[],
    existingContent: string,
    seen: Set<string>,
): { fresh: T[]; duplicates: number } {
    const present = new Set(parsePipelineRows(existingContent).map((r) => r.url));
    const fresh: T[] = [];
    let duplicates = 0;
    for (const offer of offers) {
        if (present.has(offer.url) || seen.has(offer.url)) {
            duplicates++;
            continue;
        }
        present.add(offer.url);
        fresh.push(offer);
    }
    return { fresh, duplicates };
}

export function insertPipelineLines(content: string, lines: string[]): string {
    const base = content || '# Pipeline\n\n## Pendientes\n';
    // Idempotent by construction: a line whose URL is already present is dropped,
    // so calling this twice with overlapping input cannot duplicate a posting.
    const present = new Set(parsePipelineRows(base).map((r) => r.url));
    lines = lines.filter((line) => {
        const url = line.trim().match(PIPELINE_ROW)?.[1];
        if (!url) return false;
        if (present.has(url)) return false;
        present.add(url);
        return true;
    });
    if (lines.length === 0) return content;
    const heading = base.match(/^## Pendientes\s*$/m);
    if (heading && heading.index !== undefined) {
        const insertAt = heading.index + heading[0].length;
        return base.slice(0, insertAt) + '\n' + lines.join('\n') + base.slice(insertAt);
    }
    const withHeading = base.endsWith('\n') ? base : base + '\n';
    return withHeading + '\n## Pendientes\n' + lines.join('\n') + '\n';
}

const HISTORY_HEADER = 'date\tsource\tcompany\ttitle\turl\tlocation';

export interface HistoryOffer {
    url: string;
    source?: string;
    company?: string | null;
    title: string;
    location?: string | null;
}

/**
 * Appends history rows once per (date, url). An earlier run that already wrote
 * the row is honoured instead of being duplicated, and a header written by a
 * crashed run is not repeated.
 */
export function appendHistoryRows(existing: string, offers: HistoryOffer[], date: string): string {
    const lines = existing ? existing.replace(/\n+$/, '').split(/\r?\n/) : [];
    const hasHeader = lines[0] === HISTORY_HEADER;
    const body = hasHeader ? lines.slice(1) : lines.filter((l) => l.trim());
    const keyOf = (row: string) => {
        const parts = row.split('\t');
        return `${parts[0] ?? ''}\u0000${parts[4] ?? ''}`;
    };
    const seen = new Set(body.map(keyOf));
    const rows: string[] = [];
    for (const offer of offers) {
        const tsv = (value: string | null | undefined) => (value ?? '').replace(/[\t\r\n]+/g, ' ');
        const row = [date, tsv(offer.source), tsv(offer.company), cell(offer.title), offer.url, tsv(offer.location)].join('\t');
        const key = `${date}\u0000${offer.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
    }
    const all = [HISTORY_HEADER, ...body, ...rows];
    return all.join('\n') + '\n';
}

interface AtomicWriteOptions {
    exclusive?: boolean;
    privateOnCreate?: boolean;
}

function currentMode(path: string): number | undefined {
    try {
        return statSync(path).mode & 0o777;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** Replace a file in place, or publish a new intent without replacing another. */
export function writeFileAtomicSync(path: string, content: string, options: AtomicWriteOptions = {}): void {
    mkdirSync(dirname(path) || '.', { recursive: true });
    const mode = options.exclusive ? undefined : currentMode(path);
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
        const privateStage = mode !== undefined || options.exclusive || options.privateOnCreate;
        writeFileSync(tmp, content, { flag: 'wx', mode: privateStage ? 0o600 : undefined });
        // chmod avoids reapplying the current umask to an existing file's mode.
        if (mode !== undefined) chmodSync(tmp, mode);
        if (options.exclusive) linkSync(tmp, path);
        else renameSync(tmp, path);
    } finally {
        rmSync(tmp, { force: true });
    }
}

function readOptional(path: string): string | null {
    try {
        return readFileSync(path, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

export interface ScanCommit {
    file: string;
    content: string;
}

/** Replace only changed files. Individual replacements are not a transaction. */
export function commitScan(
    writes: ScanCommit[],
    write: (path: string, content: string) => void = writeFileAtomicSync,
): string[] {
    const written: string[] = [];
    for (const { file, content } of writes) {
        if (readOptional(file) === content) continue;
        write(file, content);
        written.push(file);
    }
    return written;
}

export interface ScanPaths {
    pipeline: string;
    history: string;
    seen: string;
    pending: string;
}

interface ScanIO {
    write: typeof writeFileAtomicSync;
    remove: typeof unlinkSync;
}

const defaultIO: ScanIO = { write: writeFileAtomicSync, remove: unlinkSync };
const SEEN_LIMIT = 50_000;

interface PendingScan {
    version: 1;
    date: string;
    offers: HistoryOffer[];
}

function validOffer(value: unknown): value is HistoryOffer {
    if (!value || typeof value !== 'object') return false;
    const row = value as Record<string, unknown>;
    return typeof row.url === 'string' && /^\S+$/.test(row.url) &&
        typeof row.title === 'string' && row.title.trim().length > 0 &&
        ['company', 'source', 'location'].every((key) => row[key] == null || typeof row[key] === 'string');
}

function validDate(date: unknown): date is string {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const instant = Date.parse(date);
    return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === date;
}

function parsePendingScan(raw: string): PendingScan {
    const invalid = 'Invalid or unsupported pending ATS scan; journal was left in place';
    let pending: Partial<PendingScan> | null;
    try {
        pending = JSON.parse(raw);
    } catch {
        throw new Error(invalid);
    }
    if (pending?.version !== 1 || !validDate(pending.date) ||
        !Array.isArray(pending.offers) || pending.offers.length === 0 || !pending.offers.every(validOffer)) {
        throw new Error(invalid);
    }
    return { version: 1, date: pending.date, offers: pending.offers };
}

export function readScanSeen(path: string): string[] {
    const raw = readOptional(path);
    if (raw === null) return [];
    try {
        const urls: unknown = JSON.parse(raw);
        if (Array.isArray(urls) && urls.every((url) => typeof url === 'string')) return urls;
    } catch {
        // Refuse to overwrite state we cannot interpret.
    }
    throw new Error('Invalid seen-URL cache; existing scan state was left in place');
}

function applyPendingScan(paths: ScanPaths, batch: PendingScan, io: ScanIO): void {
    const pipeline = readOptional(paths.pipeline) ?? '';
    const history = readOptional(paths.history) ?? '';
    const seen = new Set(readScanSeen(paths.seen));
    for (const { url } of batch.offers) seen.add(url);

    // A prior process may already have saved one of these. Merge against each
    // target independently so an existing pipeline row does not suppress history.
    commitScan([
        { file: paths.pipeline, content: insertPipelineLines(pipeline, batch.offers.map(pipelineLine)) },
        { file: paths.history, content: appendHistoryRows(history, batch.offers, batch.date) },
        { file: paths.seen, content: JSON.stringify([...seen].slice(-SEEN_LIMIT)) },
    ], (file, content) => io.write(file, content, { privateOnCreate: file === paths.seen }));
    io.remove(paths.pending);
}

export function recoverPendingScan(paths: ScanPaths, io: ScanIO = defaultIO): number {
    const raw = readOptional(paths.pending);
    if (raw === null) return 0;
    const batch = parsePendingScan(raw);
    applyPendingScan(paths, batch, io);
    return batch.offers.length;
}

export function commitScanBatch(
    paths: ScanPaths, offers: HistoryOffer[], date: string, io: ScanIO = defaultIO,
): { added: number; duplicates: number } {
    if (readOptional(paths.pending) !== null) {
        throw new Error('A pending ATS scan must be recovered before saving a new batch');
    }
    const pipeline = readOptional(paths.pipeline) ?? '';
    const { fresh, duplicates } = newOffersForPipeline(offers, pipeline, new Set<string>());
    if (fresh.length === 0) return { added: 0, duplicates };
    if (!validDate(date) || !fresh.every(validOffer)) throw new Error('Invalid ATS scan batch');

    // Store only fields used on recovery, not descriptions or whole source rows.
    const batch: PendingScan = {
        version: 1,
        date,
        offers: fresh.map(({ url, title, company, source, location }) => ({ url, title, company, source, location })),
    };
    io.write(paths.pending, JSON.stringify(batch) + '\n', { exclusive: true });
    applyPendingScan(paths, batch, io);
    return { added: fresh.length, duplicates };
}
