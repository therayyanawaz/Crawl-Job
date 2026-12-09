/**
 * W35 — the reverse ATS scan is durable, incremental and consistent.
 *
 * The scan used to append every match to pipeline.md and scan-history.tsv on
 * each run. A run interrupted after the files were written but before the
 * seen-URL cache was saved re-added the same postings next time, and a run
 * that failed half-way left pipeline.md and scan-history.tsv disagreeing.
 *
 * This module makes the save step one idempotent commit: postings already in
 * pipeline.md are never added twice, history rows are keyed by URL + date, and
 * both files plus the seen cache are written atomically before the run is
 * reported as saved.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
        const row = [date, offer.source ?? '', offer.company ?? '', cell(offer.title), offer.url, offer.location ?? ''].join('\t');
        const key = `${date}\u0000${offer.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
    }
    const all = [HISTORY_HEADER, ...body, ...rows];
    return all.join('\n') + '\n';
}

/** Writes through a temp file, so a crash never leaves a truncated tracker file. */
export function writeFileAtomicSync(path: string, content: string): void {
    mkdirSync(dirname(path) || '.', { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, content);
    renameSync(tmp, path);
}

export interface ScanCommit {
    file: string;
    content: string;
}

/**
 * Commits every artifact of a scan. Writes happen only for files whose content
 * actually changed, and the seen-URL cache is part of the same commit so the
 * next run cannot re-add what this one already wrote.
 */
export function commitScan(
    writes: ScanCommit[],
    write: (path: string, content: string) => void = writeFileAtomicSync,
): string[] {
    const written: string[] = [];
    for (const { file, content } of writes) {
        const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
        if (current === content) continue;
        write(file, content);
        written.push(file);
    }
    return written;
}
