/**
 * W22 — explainable ranking with measurable feedback.
 *
 * Scores are a weighted sum of five observable components, each computed from
 * fields the crawler actually has. Nothing here hides behind an LLM: an
 * operator can read a score, see which term produced it, and change the weight.
 *
 * Feedback (applied / rejected) is stored as append-only JSONL and turned into
 * weights by a shrinkage estimator, so one early click cannot swing the model.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Job } from '../providers/_types.js';

export interface RankingWeights {
    title: number;
    location: number;
    freshness: number;
    salary: number;
    completeness: number;
}

export interface RankComponents extends RankingWeights {}

export interface RankingQuery {
    titles?: string[];
    locations?: string[];
    remoteOk?: boolean;
    now?: number;
}

export interface RankedJob {
    job: Job;
    score: number;
    components: RankComponents;
}

export type Verdict = 'applied' | 'rejected';

export interface FeedbackEvent {
    url: string;
    verdict: Verdict;
    rank?: number;
    components?: RankComponents;
    at: number;
}

export const DEFAULT_WEIGHTS: RankingWeights = {
    title: 0.34,
    location: 0.24,
    freshness: 0.16,
    salary: 0.14,
    completeness: 0.12,
};

const FRESHNESS_HALF_LIFE_DAYS = 14;
const DAY_MS = 86_400_000;

function tokenize(text: string | undefined): string[] {
    return (text ?? '')
        .toLowerCase()
        .split(/[^a-z0-9+#]+/i)
        .filter((t) => t.length > 1);
}

/** Title overlap as a Jaccard-like share of the query's own terms. */
function titleScore(job: Job, query: RankingQuery): number {
    const wanted = new Set(tokenize((query.titles ?? []).join(' ')));
    if (wanted.size === 0) return 0.5;
    const have = new Set(tokenize(job.title));
    let hits = 0;
    for (const term of wanted) if (have.has(term)) hits++;
    return hits / wanted.size;
}

function locationScore(job: Job, query: RankingQuery): number {
    if (query.remoteOk && job.remoteMode === 'remote') return 1;
    const wanted = tokenize((query.locations ?? []).join(' '));
    if (wanted.length === 0) return 0.5;
    const where = tokenize([job.location, ...(job.locations ?? [])].join(' '));
    const have = new Set(where);
    let hits = 0;
    for (const term of wanted) if (have.has(term)) hits++;
    return hits / wanted.length;
}

/** Exponential decay with a two-week half-life; an undated job is neutral. */
function freshnessScore(job: Job, now: number): number {
    const posted = job.postedAt ?? job.updatedAt;
    if (!posted) return 0.5;
    const ageDays = Math.max(0, (now - posted) / DAY_MS);
    return Math.pow(0.5, ageDays / FRESHNESS_HALF_LIFE_DAYS);
}

function salaryScore(job: Job): number {
    if (job.compensation && job.compensation.annualMin !== null) return 1;
    if (job.salary && job.salary.trim().length > 0) return 0.5;
    return 0;
}

function completenessScore(job: Job): number {
    const checks = [
        (job.description?.length ?? 0) >= 200,
        Boolean(job.compensation?.annualMin !== null && job.compensation !== undefined) || Boolean(job.salary),
        Boolean(job.location || (job.locations && job.locations.length > 0)),
        Boolean(job.postedAt),
    ];
    return checks.filter(Boolean).length / checks.length;
}

export function scoreJob(
    job: Job,
    query: RankingQuery = {},
    weights: RankingWeights = DEFAULT_WEIGHTS
): { score: number; components: RankComponents } {
    const now = query.now ?? Date.now();
    const components: RankComponents = {
        title: titleScore(job, query),
        location: locationScore(job, query),
        freshness: freshnessScore(job, now),
        salary: salaryScore(job),
        completeness: completenessScore(job),
    };
    const score =
        components.title * weights.title +
        components.location * weights.location +
        components.freshness * weights.freshness +
        components.salary * weights.salary +
        components.completeness * weights.completeness;
    return { score: Math.round(score * 1000) / 1000, components };
}

/** Ordering is deterministic: score desc, then URL, so equal scores never flap. */
export function rankJobs(
    jobs: Job[],
    query: RankingQuery = {},
    weights: RankingWeights = DEFAULT_WEIGHTS
): RankedJob[] {
    return jobs
        .map((job) => {
            const { score, components } = scoreJob(job, query, weights);
            return { job, score, components };
        })
        .sort((a, b) => (b.score - a.score) || a.job.url.localeCompare(b.job.url));
}

export function feedbackPath(): string {
    return process.env.RANKING_FEEDBACK ?? join('storage', 'ranking-feedback.jsonl');
}

export function weightsPath(): string {
    return process.env.RANKING_WEIGHTS ?? join('storage', 'ranking-weights.json');
}

export function appendFeedback(
    event: Omit<FeedbackEvent, 'at'> & { at?: number },
    path = feedbackPath()
): FeedbackEvent {
    const stored: FeedbackEvent = { ...event, at: event.at ?? Date.now() };
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(stored) + '\n', 'utf8');
    return stored;
}

export function readFeedback(path = feedbackPath()): FeedbackEvent[] {
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .flatMap((line) => {
            try {
                return [JSON.parse(line) as FeedbackEvent];
            } catch {
                return [];
            }
        });
}

const CLAMP = { min: 0.05, max: 0.5 } as const;
const PRIOR_SAMPLES = 5;

/**
 * Shrunk difference between the applied and rejected means, then normalised.
 * With no feedback this returns the defaults unchanged.
 */
export function learnWeights(
    events: FeedbackEvent[],
    base: RankingWeights = DEFAULT_WEIGHTS
): RankingWeights {
    const scored = events.filter((e) => e.components);
    if (scored.length === 0) return { ...base };
    const keys = Object.keys(base) as (keyof RankingWeights)[];
    const sums: Record<string, { applied: number; rejected: number; nA: number; nR: number }> = {};
    for (const key of keys) sums[key] = { applied: 0, rejected: 0, nA: 0, nR: 0 };
    for (const event of scored) {
        for (const key of keys) {
            const value = event.components![key];
            if (event.verdict === 'applied') { sums[key].applied += value; sums[key].nA++; }
            else { sums[key].rejected += value; sums[key].nR++; }
        }
    }
    const raw: RankingWeights = { ...base };
    let total = 0;
    for (const key of keys) {
        const { applied, rejected, nA, nR } = sums[key];
        const meanA = (applied + base[key] * PRIOR_SAMPLES) / (nA + PRIOR_SAMPLES);
        const meanR = (rejected + base[key] * PRIOR_SAMPLES) / (nR + PRIOR_SAMPLES);
        const value = Math.min(CLAMP.max, Math.max(CLAMP.min, 0.5 + 0.5 * (meanA - meanR)));
        raw[key] = value;
        total += value;
    }
    for (const key of keys) raw[key] = Math.round((raw[key] / total) * 1000) / 1000;
    return raw;
}

export function saveWeights(weights: RankingWeights, path = weightsPath()): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(weights, null, 2) + '\n', 'utf8');
    return path;
}

export function loadWeights(path = weightsPath()): RankingWeights {
    if (!existsSync(path)) return { ...DEFAULT_WEIGHTS };
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RankingWeights>;
        const merged = { ...DEFAULT_WEIGHTS };
        for (const key of Object.keys(merged) as (keyof RankingWeights)[]) {
            if (typeof parsed[key] === 'number') merged[key] = parsed[key] as number;
        }
        return merged;
    } catch {
        return { ...DEFAULT_WEIGHTS };
    }
}

/** Precision in the first ten lanes, and how early the first 'applied' lands. */
export function rankingQuality(events: FeedbackEvent[]): { samples: number; precisionAt10: number; mrr: number } {
    const ranked = events.filter((e) => typeof e.rank === 'number').sort((a, b) => a.rank! - b.rank!);
    if (ranked.length === 0) return { samples: 0, precisionAt10: 0, mrr: 0 };
    const top = ranked.filter((e) => e.rank! <= 10);
    const appliedTop = top.filter((e) => e.verdict === 'applied').length;
    const first = ranked.find((e) => e.verdict === 'applied');
    return {
        samples: ranked.length,
        precisionAt10: top.length === 0 ? 0 : Math.round((appliedTop / top.length) * 1000) / 1000,
        mrr: first ? Math.round((1 / first.rank!) * 1000) / 1000 : 0,
    };
}
