/**
 * W21 — the candidate's own policy, from validated configuration only.
 *
 * Availability, role priorities and the salary target come from
 * `config/profile.yml`. The organization's example file is never used as a
 * fallback: an absent profile means "no policy", not somebody else's numbers.
 * Invalid values are dropped with a warning instead of being guessed.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as yaml from 'js-yaml';
import type { Job } from '../providers/_types.js';
import { checkCompensationBounds } from './compensation.js';
import type { CompensationRange, CurrencyCode } from './compensation.js';
import type { FilterResult } from './filterPipeline.js';
import { matchesAnyKeyword } from './matching.js';

export interface SalaryTarget {
    min: number;
    max: number | null;
    currency: string;
}

export interface CandidatePolicy {
    source: 'profile' | 'none';
    roles: string[];
    salaryTarget: SalaryTarget | null;
    availableFrom: string | null;
    graduation: string | null;
    warnings: string[];
}

const CURRENCY_RE = /^[A-Za-z]{3}$/;

export function defaultProfilePath(): string {
    const root = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
    return resolve(root, 'config', 'profile.yml');
}

/** ISO calendar date (YYYY-MM-DD) that survives a round trip. */
export function isCalendarDate(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;

    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(year, month - 1, day));

    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() + 1 === month &&
        date.getUTCDate() === day
    );
}

function readNumber(raw: unknown): number | null {
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(value) ? value : null;
}

/**
 * Builds the policy from a parsed profile document. Exported so a test (and a
 * future config validator) can exercise the rules without touching disk.
 */
export function buildCandidatePolicy(document: unknown): CandidatePolicy {
    const warnings: string[] = [];
    const policy: CandidatePolicy = {
        source: 'profile',
        roles: [],
        salaryTarget: null,
        availableFrom: null,
        graduation: null,
        warnings,
    };

    if (!document || typeof document !== 'object') {
        warnings.push('profile.yml is not an object; no candidate policy is applied');
        return { ...policy, source: 'none' };
    }

    const doc = document as Record<string, unknown>;

    if (Array.isArray(doc.target_roles)) {
        policy.roles = doc.target_roles
            .filter((role): role is string => typeof role === 'string')
            .map((role) => role.trim())
            .filter(Boolean);
    }

    const compensation = doc.compensation as Record<string, unknown> | undefined;
    const range = compensation?.target_range as Record<string, unknown> | undefined;

    if (range) {
        const min = readNumber(range.min);
        const max = range.max === undefined || range.max === null ? null : readNumber(range.max);
        const currencyRaw = typeof compensation?.currency === 'string' ? compensation.currency.trim().toUpperCase() : '';

        if (min === null || min <= 0) {
            warnings.push('compensation.target_range.min must be a positive number; salary target ignored');
        } else if (max !== null && max <= 0) {
            warnings.push('compensation.target_range.max must be positive; salary target ignored');
        } else if (max !== null && max < min) {
            warnings.push('compensation.target_range.max is below min; salary target ignored');
        } else if (!CURRENCY_RE.test(currencyRaw)) {
            warnings.push('compensation.currency must be a 3-letter code; salary target ignored');
        } else {
            policy.salaryTarget = { min, max, currency: currencyRaw };
        }
    }

    const candidate = doc.candidate as Record<string, unknown> | undefined;
    for (const field of ['available_from', 'graduation'] as const) {
        const raw = candidate?.[field];
        if (raw === undefined || raw === null || raw === '') continue;

        const value = typeof raw === 'string' ? raw.trim() : String(raw);
        if (isCalendarDate(value)) {
            policy[field === 'available_from' ? 'availableFrom' : 'graduation'] = value;
        } else {
            warnings.push(`candidate.${field} is not a valid YYYY-MM-DD date; ignored`);
        }
    }

    return policy;
}

export function loadCandidatePolicy(profilePath = defaultProfilePath()): CandidatePolicy {
    if (!existsSync(profilePath)) {
        return {
            source: 'none',
            roles: [],
            salaryTarget: null,
            availableFrom: null,
            graduation: null,
            warnings: [`no ${profilePath}; no candidate policy is applied`],
        };
    }

    try {
        const source = readFileSync(profilePath, 'utf-8');
        // js-yaml v5 throws on empty input; an empty profile has no policy.
        const document = source.trim() ? yaml.load(source) : undefined;
        return buildCandidatePolicy(document);
    } catch (error) {
        return {
            source: 'none',
            roles: [],
            salaryTarget: null,
            availableFrom: null,
            graduation: null,
            warnings: [
                `profile.yml could not be parsed (${
                    error instanceof Error ? error.message : 'unknown error'
                }); no candidate policy is applied`,
            ],
        };
    }
}

/**
 * Salary target verdict. It rejects only a confident figure in the same
 * currency; an unknown salary or another currency is not a verdict.
 */
const KNOWN_CURRENCIES = new Set(['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD']);

function toCompensationRange(job: Job): CompensationRange | null {
    const comp = job.compensation;
    if (!comp) return null;

    const currency = (comp.currency ?? '').toUpperCase();
    return {
        annualMin: comp.annualMin,
        annualMax: comp.annualMax,
        currency: (KNOWN_CURRENCIES.has(currency) ? currency : 'UNKNOWN') as CurrencyCode,
        period: comp.period === 'unknown' ? null : comp.period,
        evidence: comp.evidence ?? '',
    };
}

export function salaryTargetVerdict(job: Job, policy: CandidatePolicy): FilterResult {
    if (!policy.salaryTarget) return { passed: true, reason: 'no salary target configured' };

    const parsed = toCompensationRange(job);
    if (!parsed) return { passed: true, reason: 'salary unknown — not compared' };

    const verdict = checkCompensationBounds(parsed, {
        min: policy.salaryTarget.min,
        max: policy.salaryTarget.max ?? undefined,
        currency: policy.salaryTarget.currency,
    });

    return verdict.outcome === 'fail'
        ? { passed: false, reason: `salary target: ${verdict.reason}` }
        : { passed: true };
}

export type RoleRelevance = 'priority' | 'not_priority' | 'unknown';

/**
 * Soft signal only: a role outside the priority list is ranked lower, never
 * rejected. An empty priority list means the signal is unknown, not "no".
 */
export function roleRelevance(job: Job, policy: CandidatePolicy): RoleRelevance {
    if (policy.roles.length === 0) return 'unknown';
    return matchesAnyKeyword(job.title ?? '', policy.roles) ? 'priority' : 'not_priority';
}
