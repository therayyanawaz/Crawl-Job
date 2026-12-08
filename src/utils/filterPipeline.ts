/**
 * src/utils/filterPipeline.ts
 *
 * Job listing filter pipeline.
 * Ported from career-ops templates/portals.example.yml filter logic.
 *
 * Applies a chain of filters to job listings from the provider system:
 *   1. Title filter (positive + negative keywords)
 *   2. Location filter (allow/block lists)
 *   3. Salary filter (min/max range)
 *   4. Content filter (positive + negative keywords in description)
 *
 * All filters are optional — only configured filters are applied.
 */

import type { Job } from '../providers/_types.js';
import { parseCompensation, checkCompensationBounds } from './compensation.js';
import type { PortalConfig, TitleFilter, LocationFilter, SalaryFilter, ContentFilter } from './portalConfig.js';

// ─── Result ───────────────────────────────────────────────────────────────────

export interface FilterResult {
    passed: boolean;
    reason?: string;
}

// ─── Individual Filters ───────────────────────────────────────────────────────

/**
 * Applies the title filter to a job listing.
 *
 * Rules:
 *   - Title must contain at least one positive keyword (if positive list is non-empty)
 *   - Title must NOT contain any negative keyword
 *   - Case-insensitive matching
 */
export function applyTitleFilter(job: Job, filter: TitleFilter): FilterResult {
    if (!filter) return { passed: true };

    const title = (job.title ?? '').toLowerCase();

    // Check negative keywords first (fast rejection)
    if (filter.negative && filter.negative.length > 0) {
        for (const neg of filter.negative) {
            if (neg && title.includes(neg.toLowerCase())) {
                return {
                    passed: false,
                    reason: `Title contains negative keyword: "${neg}"`,
                };
            }
        }
    }

    // Check positive keywords
    if (filter.positive && filter.positive.length > 0) {
        let hasPositive = false;
        for (const pos of filter.positive) {
            if (pos && title.includes(pos.toLowerCase())) {
                hasPositive = true;
                break;
            }
        }
        if (!hasPositive) {
            return {
                passed: false,
                reason: `Title lacks positive keywords from: [${filter.positive.join(', ')}]`,
            };
        }
    }

    return { passed: true };
}

/**
 * Applies the location filter to a job listing.
 *
 * Rules:
 *   - always_allow: If location matches any of these, PASS immediately
 *   - block: If location matches any of these, FAIL immediately
 *   - allow: If location matches any of these, PASS (unless blocked)
 *   - If no allow/always_allow is configured, location passes
 */
export function applyLocationFilter(job: Job, filter: LocationFilter): FilterResult {
    if (!filter) return { passed: true };

    const location = (job.location ?? '').toLowerCase();
    if (!location) return { passed: true }; // No location info — let it through

    // Always-allow takes priority
    if (filter.always_allow && filter.always_allow.length > 0) {
        for (const allow of filter.always_allow) {
            if (allow && location.includes(allow.toLowerCase())) {
                return { passed: true };
            }
        }
    }

    // Block list
    if (filter.block && filter.block.length > 0) {
        for (const block of filter.block) {
            if (block && location.includes(block.toLowerCase())) {
                return {
                    passed: false,
                    reason: `Location matches block rule: "${block}"`,
                };
            }
        }
    }

    // Allow list (if configured, must match)
    if (filter.allow && filter.allow.length > 0) {
        let hasMatch = false;
        for (const allow of filter.allow) {
            if (allow && location.includes(allow.toLowerCase())) {
                hasMatch = true;
                break;
            }
        }
        if (!hasMatch) {
            return {
                passed: false,
                reason: `Location "${job.location}" not in allow list`,
            };
        }
    }

    return { passed: true };
}

/**
 * Applies the salary filter to a job listing.
 *
 * Rules:
 *   - If salary information is missing, it passes (can't filter what we don't know)
 *   - Parses salary strings like "$80,000 - $120,000", "₹300,000 - ₹500,000", etc.
 *   - Min/max are annual values in the configured currency
 */
export function applySalaryFilter(job: Job, filter: SalaryFilter): FilterResult {
    if (!filter) return { passed: true };
    if (!job.salary) return { passed: true }; // No salary info — can't filter

    // Salary strings are parsed with currency/period/scale awareness. Anything
    // the parser cannot read confidently is treated as unknown and passes:
    // silently rejecting on a guess loses real listings.
    const parsed = parseCompensation(job.salary);
    const verdict = checkCompensationBounds(parsed, {
        min: filter.min,
        max: filter.max,
        currency: filter.currency,
    });

    if (verdict.outcome === 'fail') {
        return { passed: false, reason: verdict.reason };
    }

    return { passed: true };
}

/**
 * Applies the content filter to a job listing's description.
 *
 * Rules:
 *   - Description must contain at least one positive keyword
 *   - Description must NOT contain any negative keyword
 */
export function applyContentFilter(job: Job, filter: ContentFilter): FilterResult {
    if (!filter) return { passed: true };

    const description = (job.description ?? '').toLowerCase();
    if (!description) return { passed: true };

    // Check negative keywords
    if (filter.negative && filter.negative.length > 0) {
        for (const neg of filter.negative) {
            if (neg && description.includes(neg.toLowerCase())) {
                return {
                    passed: false,
                    reason: `Description contains negative keyword: "${neg}"`,
                };
            }
        }
    }

    // Check positive keywords
    if (filter.positive && filter.positive.length > 0) {
        let hasPositive = false;
        for (const pos of filter.positive) {
            if (pos && description.includes(pos.toLowerCase())) {
                hasPositive = true;
                break;
            }
        }
        if (!hasPositive) {
            return {
                passed: false,
                reason: `Description lacks positive keywords`,
            };
        }
    }

    return { passed: true };
}

// ─── Pipeline ─────────────────────────────────────────────────────────────────

/**
 * Runs all configured filters against a job listing.
 * Returns the first filter that rejects the job, or { passed: true }.
 */
export function runFilterPipeline(job: Job, config: PortalConfig): FilterResult {
    const filters = config.filters;

    // 1. Title filter (always applied if configured)
    if (filters.title_filter) {
        const result = applyTitleFilter(job, filters.title_filter);
        if (!result.passed) return result;
    }

    // 2. Location filter
    if (filters.location_filter) {
        const result = applyLocationFilter(job, filters.location_filter);
        if (!result.passed) return result;
    }

    // 3. Salary filter
    if (filters.salary_filter) {
        const result = applySalaryFilter(job, filters.salary_filter);
        if (!result.passed) return result;
    }

    // 4. Content filter
    if (filters.content_filter) {
        const result = applyContentFilter(job, filters.content_filter);
        if (!result.passed) return result;
    }

    return { passed: true };
}

/**
 * Convenience: filter an array of jobs, returning only passing ones.
 */
export function filterJobs(jobs: Job[], config: PortalConfig): Job[] {
    return jobs.filter(job => {
        const result = runFilterPipeline(job, config);
        if (!result.passed) {
            // Silently filter for now — could log at DEBUG level
            return false;
        }
        return true;
    });
}
