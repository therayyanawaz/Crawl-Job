/**
 * W33 — report numbering and artifact references.
 *
 * A report number is a permanent identity: it names the report file, the
 * tracker addition and every link that points at them. It was allocated by
 * writing an empty sentinel file, so a crash between reservation and write left
 * a numbered slot — or a zero-byte report — that later scans marched past.
 *
 * This module makes allocation atomic and inspectable, and resolves artifact
 * references to the file that actually exists.
 */

import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const REPORT_NUM_WIDTH = 3;

export function formatReportNumber(n: number): string {
    if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid report number: ${n}`);
    return String(n).padStart(REPORT_NUM_WIDTH, '0');
}

export function parseReportNumber(name: string): number | null {
    const m = String(name ?? '').match(/^(\d{3,})-/);
    return m ? Number(m[1]) : null;
}

export interface Allocation {
    number: number;
    reportFile: string;
    /** Artificial reservation owned by this process; release it if nothing is written. */
    phrase: string;
    release(): void;
    commit(): void;
}

/**
 * Reserves the next free number by creating the *report* file itself with
 * O_CREAT|O_EXCL. Because the placeholder is the final artifact, a crash leaves
 * a zero-byte `NNN-<name>.md` rather than an invisible sentinel, and the number
 * identity (filename and link) exists from the first instant.
 */
export function allocateReportNumber(
    reportsDir: string,
    fileNameFor: (num: string) => string,
    opts: { commitContent?: (path: string) => void; existing?: number[] } = {},
): Allocation {
    const taken = new Set<number>(opts.existing ?? []);
    for (const name of readdirSync(reportsDir)) {
        const num = parseReportNumber(name);
        if (num !== null) taken.add(num);
    }
    let candidate = (taken.size > 0 ? Math.max(...taken) : 0) + 1;

    for (let tries = 0; tries < 64; tries++, candidate++) {
        if (taken.has(candidate)) continue;
        const numText = formatReportNumber(candidate);
        const file = join(reportsDir, fileNameFor(numText));
        let fd: number;
        try {
            fd = openSync(file, 'wx');
        } catch (err: any) {
            if (err.code === 'EEXIST') continue;
            throw err;
        }
        try {
            writeSync(fd, `# Placeholder report ${numText}\n\nAllocated but not written; safe to delete.\n`);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        let settled = false;
        return {
            number: candidate,
            reportFile: file,
            phrase: 'allocated',
            commit() {
                settled = true;
            },
            release() {
                if (settled) return;
                settled = true;
                try {
                    unlinkSync(file);
                } catch {
                    /* already gone */
                }
            },
        };
    }
    throw new Error('could not allocate a report number after 64 attempts');
}

/**
 * Resolves an artifact reference (`[035](reports/035-acme-2026-01-02.md)`, a bare
 * filename, or an absolute path) to the path that exists, without silently
 * claiming success when it does not.
 */
export function resolveArtifactReference(
    reference: string,
    roots: { projectRoot: string; reportsDir: string },
): { path: string | null; reason: string } {
    const raw = String(reference ?? '').trim();
    if (!raw) return { path: null, reason: 'empty reference' };

    const markdown = raw.match(/\[[^\]]*\]\(([^)]+)\)/);
    let target = markdown ? markdown[1] : raw;
    target = target.replace(/^file:\/\//, '').trim();
    if (!target || /^(https?:|mailto:)/i.test(target)) return { path: null, reason: 'external or empty link' };

    const candidates = [
        join(roots.projectRoot, target),
        join(roots.reportsDir, target),
        join(roots.reportsDir, target.split('/').pop() ?? target),
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) return { path: candidate, reason: 'found' };
    }
    return { path: null, reason: `no file matches ${target}` };
}

export interface ArtifactAudit {
    checked: number;
    dangling: Array<{ line: number; reference: string; reason: string }>;
    placeholders: string[];
}

/**
 * Audits every markdown link in a tracker or pipeline file, and reports
 * placeholder reports that were allocated but never written.
 */
export function auditArtifacts(
    files: string[],
    roots: { projectRoot: string; reportsDir: string },
): ArtifactAudit {
    const dangling: ArtifactAudit['dangling'] = [];
    let checked = 0;
    for (const file of files) {
        if (!existsSync(file)) continue;
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const matches = lines[i].matchAll(/\[[^\]]*\]\(([^)]+)\)/g);
            for (const match of matches) {
                checked++;
                const resolved = resolveArtifactReference(match[0], roots);
                const isDocLink = /^(https?:|mailto:|#)/i.test(match[1]);
                if (!resolved.path && !isDocLink) {
                    dangling.push({ line: i + 1, reference: match[1], reason: resolved.reason });
                }
            }
        }
    }
    const placeholders: string[] = [];
    if (existsSync(roots.reportsDir)) {
        for (const name of readdirSync(roots.reportsDir)) {
            if (!name.endsWith('.md')) continue;
            const full = join(roots.reportsDir, name);
            try {
                if (readFileSync(full, 'utf8').startsWith('# Placeholder report')) placeholders.push(name);
            } catch {
                /* unreadable */
            }
        }
    }
    return { checked, dangling, placeholders };
}
