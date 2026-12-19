/**
 * Recoverable save for a reverse ATS scan. Each file is
 * replaced atomically; a pending batch lets the next run finish a partial
 * save without refetching postings or losing the original scan date.
 */

import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { assertTrackerFile, trackerEntry, TRACKER_LOCK_BASENAME, withTrackerWriteLock } from './trackerWriteLock.js';

export const PIPELINE_ROW = /^- \[[ xX]\]\s+(\S+)\s+\|\s*(.*?)\s+\|\s*(.*)$/;
const REPORT_ROW_LINK = /^- \[[xX]\]\s+\[(\d+)\]\(reports\/(\d+)-[^/\\()|]+\.md\)$/;

export interface PipelineRow { url: string; company: string; role: string; }

function barePipelineRow(line: string): PipelineRow | undefined {
    const match = line.match(PIPELINE_ROW);
    if (match && !match[1].startsWith('[')) {
        return { url: match[1], company: match[2], role: match[3] };
    }
}

function reportNumber(digits: string): string {
    return digits.replace(/^0+(?=\d)/, '');
}

export function parsePipelineRows(content: string): PipelineRow[] {
    const rows: PipelineRow[] = [];
    for (const raw of content.split(/\r?\n/)) {
        const line = raw.trim();
        if (/^- \[[xX]\]\s+\[/.test(line)) {
            // Reconcile puts the report link in the first cell and the job URL
            // in the second. Never fall back to the link as the job identity.
            const [link, url, company, role] = line.split('|').map(cell => cell.trim());
            const report = link.match(REPORT_ROW_LINK);
            if (report && reportNumber(report[1]) === reportNumber(report[2]) &&
                url && /^https?:\/\/\S+$/i.test(url) && URL.canParse(url) &&
                company !== undefined && role !== undefined) {
                rows.push({ url, company, role });
            }
            continue;
        }
        const row = barePipelineRow(line);
        if (row) rows.push(row);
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
        const url = barePipelineRow(line.trim())?.url;
        if (!url) return false;
        if (present.has(url)) return false;
        present.add(url);
        return true;
    });
    if (lines.length === 0) return content;
    const heading = base.match(/^##[ \t]+(?:Pendientes|Pending)[ \t]*(?=\r?$)/im);
    const eol = base.match(/\r?\n/)?.[0] ?? '\n';
    if (heading && heading.index !== undefined) {
        const insertAt = heading.index + heading[0].length;
        return base.slice(0, insertAt) + eol + lines.join(eol) + base.slice(insertAt);
    }
    const withHeading = base.endsWith('\n') ? base : base + eol;
    return withHeading + eol + '## Pendientes' + eol + lines.join(eol) + eol;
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
export function writeFileAtomicSync(path: string, content: string | Buffer, options: AtomicWriteOptions = {}): void {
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

function assertPendingFile(file: string): void {
    const entry = trackerEntry(file);
    if (!entry) return;
    if (!entry.isFile()) throw new Error('Pending ATS scan is not a regular file: ' + file);
    if (entry.nlink === 1n) return;

    // SIGKILL can leave the exclusive publisher's own temporary hard link.
    // Permit exactly those same-inode siblings, not aliases in another tracker.
    const prefix = basename(file) + '.';
    const leaves = readdirSync(dirname(file));
    let stagedLinks = 0n;
    for (const leaf of leaves) {
        if (!leaf.startsWith(prefix) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(leaf.slice(prefix.length))) continue;
        const staged = trackerEntry(join(dirname(file), leaf));
        if (staged?.isFile() && staged.dev === entry.dev && staged.ino === entry.ino) stagedLinks++;
    }
    if (entry.nlink !== 1n + stagedLinks) throw new Error('Pending ATS scan is aliased outside its staging files: ' + file);
}

function localScanPaths(paths: ScanPaths, pipeline: string): ScanPaths {
    const originalParent = dirname(resolve(paths.pipeline));
    const originalCache = dirname(resolve(paths.pending));
    if (dirname(resolve(paths.history)) !== originalParent || dirname(originalCache) !== originalParent ||
        dirname(resolve(paths.seen)) !== originalCache) {
        throw new Error('ATS scan artifacts must share one pipeline folder and its cache subfolder.');
    }
    const parent = dirname(pipeline);
    const cache = join(parent, basename(originalCache));
    const entry = trackerEntry(cache);
    if (entry && !entry.isDirectory()) throw new Error('ATS scan cache must be a local directory, not an alias: ' + cache);

    const local = {
        pipeline,
        history: join(parent, basename(resolve(paths.history))),
        seen: join(cache, basename(resolve(paths.seen))),
        pending: join(cache, basename(resolve(paths.pending))),
    };
    const identities = Object.values(local).map(file => file.toLowerCase());
    if (new Set(identities).size !== identities.length) throw new Error('ATS scan artifacts must be distinct files.');
    if (basename(local.history).toLowerCase() === TRACKER_LOCK_BASENAME) {
        throw new Error('ATS history file must not be the tracker writer lock.');
    }
    assertTrackerFile(local.history);
    assertTrackerFile(local.seen);
    assertPendingFile(local.pending);
    return local;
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
    // A blank tracker should not create directories or a lock just to check.
    if (!trackerEntry(paths.pending)) return 0;
    return withTrackerWriteLock(paths.pipeline, pipeline => {
        const local = localScanPaths(paths, pipeline);
        const raw = readOptional(local.pending);
        if (raw === null) return 0;
        const batch = parsePendingScan(raw);
        applyPendingScan(local, batch, io);
        return batch.offers.length;
    });
}

export function commitScanBatch(
    paths: ScanPaths, offers: HistoryOffer[], date: string, io: ScanIO = defaultIO,
): { added: number; duplicates: number } {
    if (offers.length === 0 && !trackerEntry(paths.pending)) return { added: 0, duplicates: 0 };
    return withTrackerWriteLock(paths.pipeline, pipeline => {
        const local = localScanPaths(paths, pipeline);
        if (readOptional(local.pending) !== null) {
            throw new Error('A pending ATS scan must be recovered before saving a new batch');
        }
        const existing = readOptional(local.pipeline) ?? '';
        const { fresh, duplicates } = newOffersForPipeline(offers, existing, new Set(readScanSeen(local.seen)));
        if (fresh.length === 0) return { added: 0, duplicates };
        if (!validDate(date) || !fresh.every(validOffer)) throw new Error('Invalid ATS scan batch');

        // Store only fields used on recovery, not descriptions or whole source rows.
        const batch: PendingScan = {
            version: 1,
            date,
            offers: fresh.map(({ url, title, company, source, location }) => ({ url, title, company, source, location })),
        };
        io.write(local.pending, JSON.stringify(batch) + '\n', { exclusive: true });
        applyPendingScan(local, batch, io);
        return { added: fresh.length, duplicates };
    });
}
