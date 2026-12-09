/**
 * src/sources/jsearchApi.ts
 *
 * TIER 2 — SECONDARY SOURCE: JSearch API (RapidAPI)
 *
 * JSearch provides structured job data via a REST API.
 * This is the supplementary "extra topping" layer that fills gaps
 * not covered by Google SERP results.
 *
 * API docs: https://rapidapi.com/letscrape-6bRBa3QguO5/api/jsearch
 *
 * KEY MANAGEMENT
 * ──────────────
 * - Primary key is read from JSEARCH_API_KEY env var
 * - On 429/quota errors, the system logs a warning for manual key rotation
 * - Daily quota: ~100-500 requests depending on plan
 */

import { log } from 'crawlee';
import type { RawJobListing, SearchQuery, SourceResult } from './types.js';
import { reservePaidRequest } from '../utils/paidAdmission.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const SOURCE_NAME = 'jsearch';
const API_HOST = 'jsearch.p.rapidapi.com';
const API_BASE = `https://${API_HOST}`;

// ─── API Key Management ──────────────────────────────────────────────────────

/** Default cooldown before a throttled key may be tried again (1 hour). */
const DEFAULT_KEY_COOLDOWN_MS = 60 * 60 * 1000;

function getApiKeys(): string[] {
    const keys: string[] = [];

    // Primary key from env
    const primary = process.env.JSEARCH_API_KEY?.trim();
    if (primary) keys.push(primary);

    // Rotation keys (comma-separated)
    const extras = (process.env.JSEARCH_API_KEYS_ROTATION ?? '')
        .split(',')
        .map(k => k.trim())
        .filter(Boolean);
    keys.push(...extras);

    // Dedupe: the same credential configured twice must not be retried twice.
    return [...new Set(keys)];
}

function keyCooldownMs(): number {
    const raw = Number(process.env.JSEARCH_KEY_COOLDOWN_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_KEY_COOLDOWN_MS;
}

/**
 * Per-key cooldown state, keyed by an opaque identifier so a key value is never
 * logged. The state survives for the process lifetime and is *not* cleared when
 * all keys are throttled — clearing it is exactly what caused an exhausted key
 * to be retried in a tight loop.
 */
const keyCooldowns = new Map<string, number>();

/** Stable, non-reversible identifier for log messages. */
function keyId(key: string): string {
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
        hash = (hash * 31 + key.charCodeAt(i)) | 0;
    }
    return `k${(hash >>> 0).toString(16).slice(0, 6)}`;
}

/** Returns the next key that is not in cooldown, or null when none is usable. */
function acquireKey(): string | null {
    const now = Date.now();
    for (const key of getApiKeys()) {
        const until = keyCooldowns.get(keyId(key)) ?? 0;
        if (until <= now) return key;
    }
    return null;
}

function coolDownKey(key: string, reason: string): void {
    keyCooldowns.set(keyId(key), Date.now() + keyCooldownMs());
    log.warning(
        `[JSearch] Key ${keyId(key)} throttled (${reason}); cooling down for ` +
        `${Math.round(keyCooldownMs() / 1000)}s.`
    );
}

interface ApiCallOutcome {
    data: JSearchResponse | null;
    status: 'completed' | 'rate_limited' | 'blocked' | 'misconfigured' | 'failed';
    error?: string;
}

// ─── API Caller ───────────────────────────────────────────────────────────────

interface JSearchResponse {
    status: string;
    request_id: string;
    data: JSearchJob[];
}

interface JSearchJob {
    job_id: string;
    employer_name: string;
    employer_logo: string | null;
    job_title: string;
    job_description: string;
    job_apply_link: string;
    job_city: string;
    job_state: string;
    job_country: string;
    job_employment_type: string;
    job_posted_at_datetime_utc: string;
    job_min_salary: number | null;
    job_max_salary: number | null;
    job_salary_currency: string | null;
    job_salary_period: string | null;
    job_is_remote: boolean;
}

async function callJSearchApi(
    endpoint: string,
    params: Record<string, string>,
    retries = 2
): Promise<ApiCallOutcome> {
    if (getApiKeys().length === 0) {
        log.error('[JSearch] No API key configured. Set JSEARCH_API_KEY in .env');
        return { data: null, status: 'misconfigured', error: 'JSEARCH_API_KEY not set' };
    }

    const url = `${API_BASE}/${endpoint}?${new URLSearchParams(params).toString()}`;
    let lastError = 'all configured JSearch keys are cooling down';

    for (let attempt = 1; attempt <= retries; attempt++) {
        // A key is chosen for *this* request only; a throttled key is never
        // sent again before its cooldown expires.
        const apiKey = acquireKey();
        if (!apiKey) {
            log.warning('[JSearch] No usable API key (all cooling down) — not sending a request.');
            return { data: null, status: 'rate_limited', error: lastError };
        }

        // Each attempt is a billed request, so it is reserved before it is sent.
        const admission = await reservePaidRequest('jsearch');
        if (!admission.ok) {
            log.warning(`[JSearch] Request denied by paid admission (${admission.code}): ${admission.message}`);
            return {
                data: null,
                status: admission.code === 'budget_exceeded' ? 'rate_limited' : 'misconfigured',
                error: `${admission.code}: ${admission.message}`,
            };
        }

        try {
            log.debug(`[JSearch] API call attempt ${attempt}/${retries}: ${endpoint} (key ${keyId(apiKey)})`);

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);

            let response: Response;
            try {
                response = await fetch(url, {
                    headers: {
                        'x-rapidapi-key': apiKey,
                        'x-rapidapi-host': API_HOST,
                    },
                    signal: controller.signal,
                });
                // The body is consumed before the deadline is cleared.
                if (response.status === 429) {
                    await response.body?.cancel().catch(() => {});
                }
            } finally {
                clearTimeout(timer);
            }

            if (response.status === 429) {
                coolDownKey(apiKey, 'HTTP 429');
                lastError = 'rate limited (429)';
                continue; // next attempt acquires a different key, if any
            }

            if (response.status === 401 || response.status === 403) {
                coolDownKey(apiKey, `HTTP ${response.status}`);
                lastError = `access denied (${response.status})`;
                continue;
            }

            if (!response.ok) {
                const body = await response.text().catch(() => '');
                log.warning(`[JSearch] HTTP ${response.status}: ${body.slice(0, 200)}`);
                lastError = `HTTP ${response.status}`;
                if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * attempt));
                continue;
            }

            return { data: await response.json() as JSearchResponse, status: 'completed' };

        } catch (err: any) {
            lastError = err.message;
            log.warning(`[JSearch] Attempt ${attempt} error: ${err.message}`);
            if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * attempt));
        }
    }

    const rateLimited = lastError.includes('429') || lastError.includes('cooling');
    return {
        data: null,
        status: rateLimited ? 'rate_limited' : 'failed',
        error: lastError,
    };
}

// ─── Response Mapper ──────────────────────────────────────────────────────────

function mapJSearchJob(job: JSearchJob): RawJobListing {
    const locationParts = [job.job_city, job.job_state, job.job_country].filter(Boolean);
    const location = job.job_is_remote ? 'Remote' : locationParts.join(', ') || undefined;

    let salary: string | undefined;
    // An unknown currency stays unknown: no invented ₹ default.
    const currency = job.job_salary_currency?.trim() || '';
    if (job.job_min_salary && job.job_max_salary) {
        salary = `${currency} ${job.job_min_salary}-${job.job_max_salary}/${job.job_salary_period ?? 'year'}`.trim();
    } else if (job.job_min_salary) {
        salary = `${currency} ${job.job_min_salary}+/${job.job_salary_period ?? 'year'}`.trim();
    }

    return {
        title: job.job_title,
        company: job.employer_name ?? 'Unknown',
        location,
        description: (job.job_description ?? '').slice(0, 5000),
        url: job.job_apply_link ?? '',
        salary,
        jobType: job.job_employment_type ?? undefined,
        postedDate: job.job_posted_at_datetime_utc ?? undefined,
        source: SOURCE_NAME,
        // Upstream identity was previously dropped, which forced URL-based dedup
        // and lost the same requisition across rotating apply links.
        platformJobId: job.job_id || undefined,
    };
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function fetchJSearchJobs(query: SearchQuery): Promise<SourceResult> {
    const start = Date.now();
    // A malformed or non-positive limit must not become "NaN pages" in the request.
    const requested = Number(query.maxResults);
    const maxResults = Number.isFinite(requested) && requested > 0
        ? Math.min(Math.floor(requested), 100)
        : 50;
    const numPages = Math.max(1, Math.min(Math.ceil(maxResults / 10), 10));

    log.info(`[JSearch] Starting API fetch: "${query.keywords}" in "${query.location ?? 'India'}"`);

    try {
        const params: Record<string, string> = {
            query: query.location
                ? `${query.keywords} in ${query.location}`
                : query.keywords,
            page: '1',
            num_pages: String(numPages),
            date_posted: 'week',  // Recent jobs only
            country: 'in',
        };

        const outcome = await callJSearchApi('search', params);

        if (!outcome.data?.data) {
            return {
                source: SOURCE_NAME,
                tier: 'TIER_0',
                jobs: [],
                durationMs: Date.now() - start,
                error: outcome.error ?? 'No data returned from JSearch API',
                status: outcome.status,
            };
        }

        const jobs = outcome.data.data.map(mapJSearchJob).filter(j => j.title && j.url);

        log.info(`[JSearch] ✓ Complete: ${jobs.length} jobs fetched via API`);
        return {
            source: SOURCE_NAME,
            tier: 'TIER_0',
            jobs: jobs.slice(0, maxResults),
            durationMs: Date.now() - start,
            status: jobs.length > 0 ? 'completed' : 'completed_empty',
        };

    } catch (err: any) {
        log.error(`[JSearch] ✗ Failed: ${err.message}`);
        return {
            source: SOURCE_NAME,
            tier: 'TIER_0',
            jobs: [],
            durationMs: Date.now() - start,
            error: err.message,
            status: 'failed',
        };
    }
}

/**
 * Resets key cooldowns — call at the start of each daily run.
 *
 * Deliberately explicit: cooldowns must not reset themselves, otherwise an
 * exhausted key is retried forever.
 */
export function resetJSearchKeyRotation(): void {
    keyCooldowns.clear();
    log.info('[JSearch] API key rotation reset.');
}
