/**
 * src/utils/trackerDedup.ts
 *
 * Remove duplicate entries from applications.md.
 * Ported from career-ops/dedup-tracker.mjs.
 *
 * The merge decision lives in trackerMergePolicy (W31): the strongest row is
 * kept and everything the discarded rows carried — status, report, pdf, score
 * and notes — is folded into it and logged, so no evidence is lost.
 *
 * Commands:
 *   tracker dedup [--dry-run]
 *
 * Environment:
 *   CRAWL_JOB_TRACKER  — path to applications.md (default: data/applications.md)
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { roleFuzzyMatch } from './roleMatcher.js';
import { describeMerges, planMerges, type MergeCandidate } from './trackerMergePolicy.js';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const APPS_FILE = process.env.CRAWL_JOB_TRACKER || resolve(PROJECT_ROOT, 'data', 'applications.md');

// ─── Status ranking ──────────────────────────────────────────────────────────

// Higher = more advanced in pipeline.
// Aplicado > Rechazado because active application > terminal state.
const STATUS_RANK: Record<string, number> = {
    // English canonicals (states.yml labels)
    'skip': 0,
    'discarded': 0,
    'rejected': 1,
    'evaluated': 2,
    'applied': 3,
    'responded': 4,
    'interview': 5,
    'offer': 6,
    // Spanish aliases — kept for backwards compat with existing tracker data
    'no_aplicar': 0,
    'no aplicar': 0,
    'descartado': 0,
    'descartada': 0,
    'rechazado': 1,
    'rechazada': 1,
    'evaluada': 2,
    'aplicado': 3,
    'respondido': 4,
    'entrevista': 5,
    'oferta': 6,
};

function normalizeCompany(name: string): string {
    return name.toLowerCase()
        .replace(/[()]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/[^a-z0-9 ]/g, '')
        .trim();
}

function normalizeStatus(status: string): string {
    return String(status ?? '')
        .replace(/\*\*/g, '')
        .replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '')
        .trim()
        .toLowerCase();
}

function statusRank(status: string): number {
    return STATUS_RANK[normalizeStatus(status)] || 0;
}

function isAdvancedStatus(status: string): boolean {
    return statusRank(status) >= STATUS_RANK.applied;
}

function extractReportNum(reportStr: string): number | null {
    const m = String(reportStr ?? '').match(/\[(\d+)\]/);
    return m ? parseInt(m[1], 10) : null;
}

function sameReportIdentity(a: TrackerEntry, b: TrackerEntry): boolean {
    if (a.num === b.num) return true;
    const reportA = extractReportNum(a.report);
    const reportB = extractReportNum(b.report);
    return reportA !== null && reportA === reportB;
}

function pairKey(a: TrackerEntry, b: TrackerEntry): string {
    return [a.num, b.num].sort((x, y) => x - y).join(':');
}

function roleMatch(a: TrackerEntry, b: TrackerEntry, protectedFuzzyPairs: Set<string>): boolean {
    if (sameReportIdentity(a, b)) return true;
    if (!roleFuzzyMatch(a.role, b.role)) return false;

    // Fuzzy title matches are intentionally conservative once either row has
    // entered the real application pipeline. Keep both unless exact report identity.
    if (isAdvancedStatus(a.status) || isAdvancedStatus(b.status)) {
        const key = pairKey(a, b);
        if (!protectedFuzzyPairs.has(key)) {
            protectedFuzzyPairs.add(key);
            console.warn(`⚠️  Keep #${a.num} and #${b.num}: fuzzy role match but advanced status requires exact report identity`);
        }
        return false;
    }

    return true;
}

function parseScore(s: string): number {
    const m = s.replace(/\*\*/g, '').match(/([\d.]+)/);
    return m ? parseFloat(m[1]) : 0;
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface TrackerEntry {
    num: number;
    date: string;
    company: string;
    role: string;
    score: string;
    status: string;
    pdf: string;
    report: string;
    notes: string;
    raw: string;
    lineIdx?: number;
}

// Rebuild a markdown table row from cells produced by line.split('|').
// Drops the leading empty cell and trailing empty if present.
function rebuildRow(parts: string[]): string {
    const cells = parts.slice(1);
    if (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
    return '| ' + cells.join(' | ') + ' |';
}

function parseAppLine(line: string, lineIdx: number): TrackerEntry | null {
    const parts = line.split('|').map(s => s.trim());
    if (parts.length < 9) return null;
    const num = parseInt(parts[1], 10);
    if (isNaN(num)) return null;
    return {
        num,
        date: parts[2],
        company: parts[3],
        role: parts[4],
        score: parts[5],
        status: parts[6],
        pdf: parts[7],
        report: parts[8],
        notes: parts[9] || '',
        raw: line,
        lineIdx,
    };
}

// ─── Main dedup logic ────────────────────────────────────────────────────────

export async function dedupTracker(args: string[] = []): Promise<void> {
    const DRY_RUN = args.includes('--dry-run');

    if (!existsSync(APPS_FILE)) {
        console.log('No applications.md found. Nothing to dedup.');
        return;
    }

    const content = readFileSync(APPS_FILE, 'utf-8');
    const lines = content.split('\n');

    // Parse all entries
    const entries: TrackerEntry[] = [];
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('|')) continue;
        const app = parseAppLine(lines[i], i);
        if (app && app.num > 0) {
            entries.push(app);
        }
    }
    console.log(`📊 ${entries.length} entries loaded`);

    // Group by company
    const groups = new Map<string, TrackerEntry[]>();
    for (const entry of entries) {
        const key = normalizeCompany(entry.company);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(entry);
    }

    // Find duplicates
    let removed = 0;
    const linesToRemove = new Set<number>();
    const protectedFuzzyPairs = new Set<string>();

    // W31: the merge decision (which row wins, what it inherits) lives in
    // trackerMergePolicy so dedup and merge cannot disagree about it.
    const candidates: MergeCandidate[] = entries.map((e) => ({
        num: e.num,
        date: e.date,
        company: e.company,
        role: e.role,
        score: e.score,
        status: e.status,
        pdf: e.pdf,
        report: e.report,
        notes: e.notes,
    }));
    const byNum = new Map(entries.map((e) => [e.num, e]));
    const { outcomes, held } = planMerges(candidates);

    for (const outcome of outcomes) {
        const keeperEntry = byNum.get(outcome.keeper.num);
        if (!keeperEntry || keeperEntry.lineIdx === undefined) continue;
        const parts = lines[keeperEntry.lineIdx].split('|').map((x) => x.trim());
        parts[2] = outcome.keeper.date;
        parts[5] = outcome.keeper.score;
        parts[6] = outcome.keeper.status;
        parts[7] = outcome.keeper.pdf;
        parts[8] = outcome.keeper.report;
        parts[9] = outcome.keeper.notes;
        lines[keeperEntry.lineIdx] = rebuildRow(parts);
        for (const line of describeMerges([outcome])) console.log(`  📝 ${line}`);
        for (const dup of outcome.merged) {
            const dupEntry = byNum.get(dup.num);
            if (dupEntry?.lineIdx === undefined) continue;
            linesToRemove.add(dupEntry.lineIdx);
            removed++;
            console.log(`  🗑️  Remove #${dup.num} (${dup.company} — ${dup.role}, ${dup.score})`);
        }
    }
    for (const h of held) {
        console.log(`  ⏸️  Held #${h.a}/#${h.b}: possible duplicate (${h.reason}) — re-run with --include-weak to merge`);
    }

    // Remove lines in reverse order to preserve indices
    const sortedRemoveIndices = [...linesToRemove].sort((a, b) => b - a);
    for (const idx of sortedRemoveIndices) {
        lines.splice(idx, 1);
    }

    console.log(`\n📊 ${removed} duplicates removed`);

    if (!DRY_RUN && removed > 0) {
        copyFileSync(APPS_FILE, APPS_FILE + '.bak');
        writeFileSync(APPS_FILE, lines.join('\n'));
        console.log('✅ Written to applications.md (backup: applications.md.bak)');
    } else if (DRY_RUN) {
        console.log('(dry-run — no changes written)');
    } else {
        console.log('✅ No duplicates found');
    }
}
