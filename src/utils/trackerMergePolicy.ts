/**
 * W31 — merging duplicate rows must not cost evidence.
 *
 * Dedup and merge both decide that two rows are one application. The old
 * rules kept the highest score and copied only the most advanced status, so a
 * report link, a PDF marker or a note attached to the discarded row vanished
 * from the tracker without a trace.
 *
 * This module owns the merge decision in one place: which status wins, which
 * report wins, and how the losing row's information is folded into the kept
 * row rather than dropped.
 */

import { ISO_DATE_RE } from './applicationStore.js';

export interface MergeCandidate {
    num: number;
    date: string;
    company: string;
    role: string;
    score: string;
    status: string;
    pdf: string;
    report: string;
    notes: string;
}

export interface MergeOutcome {
    keeper: MergeCandidate;
    merged: MergeCandidate[];
    /** Human-readable record of every value taken from a discarded row. */
    provenance: string[];
}

export function statusRank(status: string): number {
    const s = (status || '').toLowerCase();
    if (s.includes('offer')) return 6;
    if (s.includes('interview')) return 5;
    if (s.includes('applied')) return 4;
    if (s.includes('evaluated') || s.includes('scored')) return 3;
    if (s.includes('rejected')) return 2;
    if (s.includes('skip') || s.includes('discard')) return 1;
    return 0;
}

export function parseScore(score: string): number {
    const m = String(score ?? '').match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
    if (m) {
        const value = Number(m[1]) / Number(m[2] || 1);
        return Number.isFinite(value) ? value : 0;
    }
    const n = Number.parseFloat(String(score ?? ''));
    return Number.isFinite(n) ? n : 0;
}

export function reportNumber(report: string): number | null {
    const m = String(report ?? '').match(/(\d{3,})/);
    return m ? Number(m[1]) : null;
}

export function normalizeCompanyKey(name: string): string {
    return String(name ?? '')
        .toLowerCase()
        .replace(/\b(pvt|private|ltd|limited|inc|llc|corp|corporation|technologies|technology|solutions|services)\b/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

export function normalizeRoleKey(role: string): string {
    return String(role ?? '')
        .toLowerCase()
        .replace(/\b(fresher|entry|junior|jr|intern|internship|graduate|trainee)\b/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function tokenSimilarity(a: string, b: string): number {
    const ta = new Set(a.split(' ').filter(Boolean));
    const tb = new Set(b.split(' ').filter(Boolean));
    if (ta.size === 0 || tb.size === 0) return 0;
    let shared = 0;
    for (const t of ta) if (tb.has(t)) shared++;
    return shared / Math.max(ta.size, tb.size);
}

export interface DuplicateVerdict {
    duplicate: boolean;
    confidence: 'exact' | 'strong' | 'weak' | 'none';
    reason: string;
}

/**
 * Exact report identity is decisive. Otherwise a duplicate needs the same
 * company *and* a role that is at least a strong token match; a weak match is
 * reported as 'weak' and left for the operator rather than merged blindly.
 */
export function classifyDuplicate(a: MergeCandidate, b: MergeCandidate): DuplicateVerdict {
    if (a.num === b.num) return { duplicate: false, confidence: 'none', reason: 'same row' };
    const reportA = reportNumber(a.report);
    const reportB = reportNumber(b.report);
    if (reportA !== null && reportA === reportB) {
        return { duplicate: true, confidence: 'exact', reason: `same report #${reportA}` };
    }

    const companyA = normalizeCompanyKey(a.company);
    const companyB = normalizeCompanyKey(b.company);
    if (companyA !== companyB || companyA === '') {
        return { duplicate: false, confidence: 'none', reason: 'different companies' };
    }

    const roleA = normalizeRoleKey(a.role);
    const roleB = normalizeRoleKey(b.role);
    if (roleA === roleB && roleA !== '') return { duplicate: true, confidence: 'strong', reason: 'same normalized role' };

    const similarity = tokenSimilarity(roleA, roleB);
    if (similarity >= 0.6) return { duplicate: true, confidence: 'strong', reason: `role similarity ${similarity.toFixed(2)}` };
    if (similarity >= 0.34) return { duplicate: true, confidence: 'weak', reason: `role similarity ${similarity.toFixed(2)}` };
    return { duplicate: false, confidence: 'none', reason: `role similarity ${similarity.toFixed(2)}` };
}

function earlierDate(a: string, b: string): string {
    if (!ISO_DATE_RE.test(a)) return b;
    if (!ISO_DATE_RE.test(b)) return a;
    return a <= b ? a : b;
}

/**
 * Folds a cluster into one row. The keeper is the strongest record (report
 * link, then score, then the earliest date); status takes the most advanced
 * value; every other non-empty field from a discarded row is preserved and
 * attributed in the keeper's notes.
 */
export function mergeCluster(cluster: MergeCandidate[]): MergeOutcome {
    if (cluster.length === 0) throw new Error('mergeCluster: empty cluster');
    const ranked = [...cluster].sort((a, b) => {
        const reportA = reportNumber(a.report) !== null ? 1 : 0;
        const reportB = reportNumber(b.report) !== null ? 1 : 0;
        if (reportA !== reportB) return reportB - reportA;
        const scoreDelta = parseScore(b.score) - parseScore(a.score);
        if (scoreDelta !== 0) return scoreDelta;
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return a.num - b.num;
    });

    const keeper: MergeCandidate = { ...ranked[0] };
    const merged: MergeCandidate[] = [];
    const provenance: string[] = [];

    for (const other of ranked.slice(1)) {
        merged.push(other);

        if (statusRank(other.status) > statusRank(keeper.status)) {
            provenance.push(`status ${other.status} from #${other.num}`);
            keeper.status = other.status;
        }
        if (reportNumber(keeper.report) === null && reportNumber(other.report) !== null) {
            provenance.push(`report ${other.report} from #${other.num}`);
            keeper.report = other.report;
        }
        if (keeper.pdf === '❌' && other.pdf !== '❌' && other.pdf !== '') {
            provenance.push(`pdf ${other.pdf} from #${other.num}`);
            keeper.pdf = other.pdf;
        }
        const keepScore = parseScore(keeper.score);
        const otherScore = parseScore(other.score);
        if (otherScore > keepScore) {
            provenance.push(`score ${other.score} from #${other.num}`);
            keeper.score = other.score;
        }
        keeper.date = earlierDate(keeper.date, other.date);
        const note = (other.notes ?? '').trim();
        if (note && !String(keeper.notes ?? '').includes(note)) {
            provenance.push(`notes from #${other.num}`);
            keeper.notes = keeper.notes ? `${keeper.notes} | merged #${other.num}: ${note}` : `merged #${other.num}: ${note}`;
        }
    }
    return { keeper, merged, provenance };
}

/**
 * Applies a merge across many clusters while refusing any cluster where a
 * weak match would join rows that share a company but not a role.
 */
export function planMerges(
    candidates: MergeCandidate[],
    opts: { includeWeak?: boolean } = {},
): { outcomes: MergeOutcome[]; held: Array<{ a: number; b: number; reason: string }> } {
    const outcomes: MergeOutcome[] = [];
    const held: Array<{ a: number; b: number; reason: string }> = [];
    const consumed = new Set<number>();

    for (let i = 0; i < candidates.length; i++) {
        if (consumed.has(i)) continue;
        const cluster = [candidates[i]];
        for (let j = i + 1; j < candidates.length; j++) {
            if (consumed.has(j)) continue;
            const verdict = classifyDuplicate(candidates[i], candidates[j]);
            if (!verdict.duplicate) continue;
            if (verdict.confidence === 'weak' && !opts.includeWeak) {
                held.push({ a: candidates[i].num, b: candidates[j].num, reason: verdict.reason });
                continue;
            }
            consumed.add(j);
            cluster.push(candidates[j]);
        }
        if (cluster.length > 1) {
            consumed.add(i);
            outcomes.push(mergeCluster(cluster));
        }
    }
    return { outcomes, held };
}

/** Every removed row's identity, so a merge can be audited after the fact. */
export function describeMerges(outcomes: MergeOutcome[]): string[] {
    const lines: string[] = [];
    for (const outcome of outcomes) {
        for (const row of outcome.merged) {
            lines.push(
                `merged #${row.num} (${row.company} — ${row.role}, ${row.score}, ${row.status}) into ` +
                `#${outcome.keeper.num}${outcome.provenance.length ? '; carried: ' + outcome.provenance.join('; ') : ''}`
            );
        }
    }
    return lines;
}
