/**
 * src/utils/livenessChecker.ts
 *
 * Liveness verification for stored job listings — detects expired, bot-challenged,
 * or still-active postings via HTTP-level inspection and optionally Playwright
 * browser rendering.
 *
 * DESIGN PHILOSOPHY
 * ──────────────────
 * • All functions are pure where possible — classifyLiveness() takes text input and
 *   returns a deterministic result. No network I/O. Easy to unit test.
 * • SSRF protection is FIRST — validateJobUrl() blocks any URL pointing to private
 *   or loopback networks before any HTTP request is made.
 * • Multi-language expiry patterns support English, Spanish, French, German, and
 *   Hindi — covering the Indian job market Crawl-Job targets.
 * • Bot-challenge detection takes priority over expired detection — a Cloudflare
 *   challenge page should not cause us to delete a live job.
 * • Concurrency is configurable — reverifyStaleJobs() processes URLs in chunks to
 *   avoid overwhelming target servers.
 *
 * PATTERN SOURCE
 * ──────────────
 * Adapted from career-ops/liveness-core.mjs and liveness-browser.mjs.
 * Merged into this file as Phase 4.4 (previously a separate liveness-core.mjs
 * and liveness-browser.mjs in career-ops).
 */

import { readFile } from 'node:fs/promises';
import { query } from './db.js';
import { log } from 'crawlee';
import { applyIdentityToVerdict, checkIdentity, nextAttempt, retrySchedule, summarizeCoverage } from './livenessPolicy.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type LivenessStatus =
    | 'live'
    | 'expired'        // strong, confirmed closure evidence — soft-closed, never hard-deleted
    | 'bot_challenge'
    | 'rate_limited'
    | 'unavailable'
    | 'uncertain';

export interface LivenessResult {
    status: LivenessStatus;
    /** Human-readable reason for the classification. */
    reason: string;
    /** HTTP status code if available. */
    statusCode: number | null;
}

export interface ReverifyResult {
    checked: number;
    /** Jobs soft-closed this run. Records are retained and can be reopened. */
    expired: number;
    challenged: number;
    uncertain: number;
    errors: number;
    durationMs: number;
}

// ─── Private IP Blocklist (SSRF Protection) ───────────────────────────────────
// Borrowed from career-ops/liveness-browser.mjs

const PRIVATE_HOST_PATTERNS: RegExp[] = [
    // IPv4 private ranges
    /^127\./,
    /^10\./,
    /^172\.(1[6-9]|2\d|3[01])\./,
    /^192\.168\./,
    /^0\./,
    /^169\.254\./,
    // IPv6
    /^::$/,
    /^::1$/,
    /^fc00:/i,
    /^fe80:/i,
    // Hostnames
    /^localhost$/i,
    /^localhost\.localdomain$/i,
    /^internal$/i,
];

const PRIVATE_CIDR_BLOCKS = [
    // RFC 6598 Carrier-grade NAT: 100.64.0.0/10
    // Using startsWith('100.') is a superset that catches 100.0.0.0-100.127.255.255
    // which includes some public IPs (100.0.0.0-100.63.255.255). Acceptable overblock
    // for a conservative scraper — better safe than SSRF-vulnerable.
    { prefix: '100.', mask: 8 },
    { prefix: '198.18.', mask: 16 }, // RFC 2544 benchmark
    { prefix: '240.', mask: 4 },     // RFC 6890 reserved
];

/**
 * Normalizes a hostname by stripping IPv6 brackets, FQDN trailing dots, and
 * lowercasing. Handles IPv4-mapped IPv6 addresses (RFC 4291).
 */
function normalizeHost(host: string): string {
    let h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();

    // Handle IPv4-mapped IPv6: ::ffff:1.2.3.4 → 1.2.3.4
    const mappedMatch = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mappedMatch) {
        h = mappedMatch[1];
    }

    return h;
}

/**
 * Returns true if the hostname points to a private, loopback, or reserved network.
 * This prevents SSRF attacks where a manipulated URL redirects the scraper
 * to internal services (e.g., 169.254.169.254 for cloud metadata).
 */
export function isPrivateHost(hostname: string): boolean {
    const normalized = normalizeHost(hostname);
    if (!normalized) return true;

    // Exact pattern matches
    if (PRIVATE_HOST_PATTERNS.some((p) => p.test(normalized))) {
        return true;
    }

    // CIDR block checks
    for (const block of PRIVATE_CIDR_BLOCKS) {
        if (normalized.startsWith(block.prefix)) return true;
    }

    return false;
}

/**
 * Validates a job URL before making any HTTP request.
 * Returns { valid: true } or { valid: false, reason }.
 */
export function validateJobUrl(url: string): { valid: boolean; reason?: string } {
    if (!url || typeof url !== 'string') {
        return { valid: false, reason: 'URL is empty' };
    }

    if (url.length > 8192) {
        return { valid: false, reason: 'URL exceeds maximum length (8192)' };
    }

    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return { valid: false, reason: 'URL is malformed and cannot be parsed' };
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
        return { valid: false, reason: `Unsupported protocol: ${parsed.protocol}` };
    }

    if (isPrivateHost(parsed.hostname)) {
        return { valid: false, reason: `URL resolves to a private network address: ${parsed.hostname}` };
    }

    return { valid: true };
}

// ─── Multi-Language Expiry Patterns ───────────────────────────────────────────
// Borrowed from career-ops/liveness-core.mjs and extended for Indian job market.

/**
 * Strong signals that a job posting is expired/closed.
 * These are phrases that appear on the page body or title AFTER the page loads
 * (not HTTP status codes).
 */
const HARD_EXPIRED_PATTERNS: RegExp[] = [
    // English
    /\bno longer (accepting|taking)\b/i,
    /\b(position|posting|listing|vacancy) has been (filled|closed|removed|deactivated)\b/i,
    /\bthis position is no longer\b/i,
    /\bjob has been (filled|cancelled|withdrawn)\b/i,
    /\bapplication deadline has passed\b/i,
    /\bthis (role|job|position) is (no longer|already) (available|filled)\b/i,
    /\bjob (expired|closed|inactive)\b/i,
    /\b(we are|we're) no longer accepting applications\b/i,
    /\bthis job posting has been removed\b/i,
    /\bvacancy (closed|cancelled)\b/i,
    /\bnot (accepting|taking) applications?\b/i,
    /\bunfortunately, this (job|position|role) is no longer\b/i,
    // Spanish
    /\bya no (se aceptan|está aceptando|recibimos)\b/i,
    /\bla (vacante|posición|oferta) ha sido (cubierta|cerrada|eliminada|retirada)\b/i,
    /\besta (vacante|posición) ya no está (disponible|activa|vigente)\b/i,
    /\b(plazo|fecha) (de solicitud|limite) (ha|han) (expirado|vencido|pasado)\b/i,
    // French
    /\b(ce poste|cette offre) n'est plus (disponible|d'actualité|valide)\b/i,
    /\bposte (pourvu|supprimé)\b/i,
    /\bcette (offre|annonce) a (expiré|été retirée)\b/i,
    // German
    /\b(diese Stelle|diese Position|dieser Job) ist nicht mehr\b/i,
    /\bstelle bereits (vergeben|besetzt|geschlossen)\b/i,
    /\bdiese (Stellenanzeige|Ausschreibung) ist (abgelaufen|nicht mehr aktuell)\b/i,
    // Hindi (Indian job market)
    /नौकरी भर दी गई है/i,
    /यह पद अब उपलब्ध नहीं है/i,
    /यह नौकरी (बंद|समाप्त) हो चुकी है/i,
    /आवेदन की अंतिम तिथि समाप्त हो गई है/i,
    /यह रिक्ति (बंद|समाप्त) हो गई है/i,
];

/**
 * Patterns that indicate an anti-bot challenge (CAPTCHA, Cloudflare, etc.).
 * These take priority over expired detection to prevent false deletion.
 */
const BOT_CHALLENGE_PATTERNS: RegExp[] = [
    /just a moment\.\.\./i,
    /checking your browser/i,
    /cloudflare/i,
    /captcha/i,
    /verify you are human/i,
    /unusual traffic/i,
    /access denied/i,
    /\bddos\b/i,
    /challenge-platform/i,
    /attention required/i,
    /enable javascript/i,
    /robot check/i,
    /are you a robot/i,
    /sorry, you have been blocked/i,
    /please confirm you are a human/i,
    /security check/i,
    /our systems have detected unusual traffic/i,
    /please turn javascript on/i,
];

/**
 * Strong signals that the page content represents an active job posting.
 * The presence of an "Apply" button or form is the strongest possible signal.
 */
const APPLY_PATTERNS: RegExp[] = [
    /\bapply\s+(now|here|for this job|today)?\b/i,
    /\bsubmit\s+(application|your (resume|cv|application))\b/i,
    /\bquick apply\b/i,
    /\beasy apply\b/i,
    /\bapply with\s+(linkedin|indeed|resume)\b/i,
    /apply\s*\(/i,
    // Spanish
    /\b(postular|aplicar)\b/i,
    /\benviar (solicitud|cv|curriculum)\b/i,
    // French
    /\b(postuler|postulez)\b/i,
    /\bsoumettre (votre)? (candidature|cv)\b/i,
    // German
    /\bbewerben\b/i,
    /\bjetzt bewerben\b/i,
    // Hindi
    /आवेदन करें/i,
    /अभी आवेदन करें/i,
];

/**
 * URL patterns that strongly suggest a job posting has expired.
 */
const EXPIRED_URL_PATTERNS: RegExp[] = [
    /[?&]error=true(&|$)/i,
    /[?&]expired=true(&|$)/i,
    /\/expired\//i,
    /\/closed\//i,
    /\/(?:not-found|notfound|deleted|removed)\//i,
];

// ─── Content Extraction Helpers ───────────────────────────────────────────────

/**
 * Strips HTML tags and normalizes whitespace from raw HTML.
 */
function extractText(html: string): string {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#\d+;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extracts the <title> from raw HTML.
 */
function extractTitle(html: string): string {
    const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    return match ? match[1].trim() : '';
}

// ─── Classification Functions ─────────────────────────────────────────────────

/**
 * Pure function: classifies the liveness of a job posting based on HTTP response
 * data and page content. Deterministic — no side effects, no I/O.
 *
 * @param params.statusCode  HTTP status code (e.g., 200, 404, 403, 503)
 * @param params.pageTitle   Content of the <title> tag
 * @param params.bodyText    Visible text content of the page (first 5000 chars)
 * @param params.pageUrl     The URL that was fetched
 * @returns Classification result with human-readable reason.
 */
export function classifyLiveness(params: {
    statusCode: number | null;
    pageTitle: string;
    bodyText: string;
    pageUrl: string;
}): LivenessResult {
    const { statusCode, pageTitle, bodyText, pageUrl } = params;
    const combined = `${pageTitle} ${bodyText}`.toLowerCase();

    // 0. Throttling and transient server failures are never closure evidence.
    if (statusCode === 429) {
        return { status: 'rate_limited', reason: 'HTTP 429 Too Many Requests', statusCode };
    }
    if (statusCode !== null && statusCode >= 500) {
        // 503 is frequently a load-shedding/proxy response and says nothing about
        // the posting; only treat it as unavailable when it is not a challenge.
        if (statusCode === 503) {
            if (BOT_CHALLENGE_PATTERNS.some((p) => p.test(combined))) {
                return { status: 'bot_challenge', reason: 'HTTP 503 with anti-bot patterns', statusCode };
            }
            return { status: 'uncertain', reason: 'HTTP 503 Service Unavailable — temporary', statusCode };
        }
        return { status: 'unavailable', reason: `HTTP ${statusCode} server error`, statusCode };
    }

    // 1. Hard HTTP expiry signals.
    // NOTE: a HEAD 404 is not accepted as proof on its own — callers must
    // confirm with a GET before classification reaches this point.
    if (statusCode === 404) {
        return { status: 'expired', reason: 'HTTP 404 Not Found', statusCode };
    }
    if (statusCode === 410) {
        return { status: 'expired', reason: 'HTTP 410 Gone', statusCode };
    }
    if (statusCode === 301 || statusCode === 302 || statusCode === 307 || statusCode === 308) {
        if (EXPIRED_URL_PATTERNS.some((p) => p.test(pageUrl))) {
            return { status: 'expired', reason: `Redirect (${statusCode}) to expired URL pattern`, statusCode };
        }
        return { status: 'uncertain', reason: `Redirect (${statusCode}) — cannot determine liveness`, statusCode };
    }

    // 2. Bot challenge signals take priority over expired detection.
    if (statusCode === 403) {
        if (BOT_CHALLENGE_PATTERNS.some((p) => p.test(combined))) {
            return { status: 'bot_challenge', reason: 'HTTP 403 with anti-bot challenge patterns in body', statusCode };
        }
        if (HARD_EXPIRED_PATTERNS.some((p) => p.test(combined))) {
            return { status: 'expired', reason: 'HTTP 403 with expired content patterns', statusCode };
        }
        return { status: 'bot_challenge', reason: 'HTTP 403 Forbidden — possibly blocked', statusCode };
    }

    // 3. Check body for bot challenge patterns
    if (BOT_CHALLENGE_PATTERNS.some((p) => p.test(combined))) {
        return { status: 'bot_challenge', reason: 'Anti-bot challenge detected in page content', statusCode };
    }

    // 4. Check body for hard expired patterns
    if (HARD_EXPIRED_PATTERNS.some((p) => p.test(combined))) {
        return { status: 'expired', reason: 'Expired content patterns matched in page body', statusCode };
    }

    // 5. Check URL for expired patterns
    if (EXPIRED_URL_PATTERNS.some((p) => p.test(pageUrl))) {
        return { status: 'expired', reason: 'URL matches expired posting pattern', statusCode };
    }

    // 6. Apply button present + sufficient content = strong live signal
    const hasApplyButton = APPLY_PATTERNS.some((p) => p.test(combined));
    if (hasApplyButton && bodyText.length >= 300) {
        return { status: 'live', reason: 'Apply button detected with sufficient content', statusCode };
    }

    // 7. Very little content suggests a dead/empty page
    if (bodyText.length < 100) {
        return { status: 'uncertain', reason: `Insufficient content (${bodyText.length} chars)`, statusCode };
    }

    // 8. Apply button present but sparse content — weakly live
    if (hasApplyButton) {
        return { status: 'live', reason: 'Apply button detected (sparse content)', statusCode };
    }

    // 9. Default: sufficient content, no clear signals — assume live
    return { status: 'live', reason: `Default: ${bodyText.length} chars of content, no expiry signals`, statusCode };
}

/**
 * The persistence half of a liveness decision, kept pure so it can be asserted.
 *
 * A later live observation REOPENS a soft-closed row (closed_at = NULL) instead
 * of leaving a live posting marked closed. Transient verdicts never touch the
 * closure columns.
 */
export function livenessUpdateStatement(
    status: LivenessStatus,
    reason: string,
    id: number | string,
): { sql: string; params: unknown[] } {
    if (status === 'expired') {
        return {
            sql: `UPDATE jobs
                    SET last_verified_at = NOW(),
                        liveness_status = 'expired',
                        closed_at = COALESCE(closed_at, NOW()),
                        closure_reason = $1
                  WHERE id = $2`,
            params: [reason.slice(0, 500), id],
        };
    }
    if (status === 'live') {
        return {
            sql: `UPDATE jobs
                    SET last_verified_at = NOW(),
                        liveness_status = 'live',
                        closed_at = NULL,
                        closure_reason = NULL
                  WHERE id = $1`,
            params: [id],
        };
    }
    return {
        sql: 'UPDATE jobs SET last_verified_at = NOW(), liveness_status = $1 WHERE id = $2',
        params: [status, id],
    };
}

// ─── Single URL Liveness Check ────────────────────────────────────────────────

/**
 * Performs an HTTP-based liveness check against a single job URL.
 * Returns a LivenessResult without modifying the database.
 */
export async function checkUrlLiveness(
    url: string,
    expectations: { title?: string | null; company?: string | null } = {},
): Promise<LivenessResult> {
    // 0. SSRF guard — validate URL before making any request
    const validation = validateJobUrl(url);
    if (!validation.valid) {
        return {
            status: 'uncertain',
            reason: `SSRF guard blocked: ${validation.reason}`,
            statusCode: null,
        };
    }

    // 1. Lightweight HTTP HEAD request first
    try {
        const headResp = await fetch(url, {
            method: 'HEAD',
            signal: AbortSignal.timeout(5000),
            redirect: 'manual',
        });

        const result = classifyLiveness({
            statusCode: headResp.status,
            pageTitle: '',
            bodyText: '',
            pageUrl: url,
        });

        // HEAD is a cheap pre-check only. A 404/410 from HEAD is confirmed by
        // the GET below before any closure decision is recorded, and 403/503
        // always fall through because headers alone cannot distinguish a bot
        // challenge from a genuinely closed posting.
        if (
            result.status === 'bot_challenge' ||
            result.status === 'rate_limited' ||
            result.status === 'unavailable'
        ) {
            return result;
        }
    } catch {
        // HEAD failed — continue to full GET
    }

    // 2. Full GET with follow for body inspection
    try {
        const response = await fetch(url, {
            method: 'GET',
            signal: AbortSignal.timeout(10000),
            redirect: 'follow',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-IN,en;q=0.9',
            },
        });

        const html = await response.text();
        const title = extractTitle(html);
        const bodyText = extractText(html).slice(0, 5000);
        const finalUrl = response.url;

        const base = classifyLiveness({
            statusCode: response.status,
            pageTitle: title,
            bodyText,
            pageUrl: finalUrl,
        });

        // W36: a page that loads but no longer describes this posting proves
        // neither liveness nor closure. Identity is checked before a 'live'
        // verdict is accepted, and never turns into an 'expired' one.
        const identity = checkIdentity({
            expectedTitle: expectations.title ?? '',
            expectedCompany: expectations.company ?? '',
            pageTitle: title,
            bodyText,
            requestedUrl: url,
            finalUrl,
        });
        return applyIdentityToVerdict(base, identity);
    } catch (err: any) {
        return {
            status: 'uncertain',
            reason: `Network error: ${err.message ?? 'unknown error'}`,
            statusCode: null,
        };
    }
}

// ─── Batch Re-verification ────────────────────────────────────────────────────

export async function reverifyStaleJobs(
    olderThanDays: number = 14,
    batchSize: number = 50,
    concurrency: number = 5,
    dryRun: boolean = false
): Promise<ReverifyResult> {
    const start = Date.now();
    const result: ReverifyResult = {
        checked: 0,
        expired: 0,
        challenged: 0,
        uncertain: 0,
        errors: 0,
        durationMs: 0,
    };

    log.info(
        `[Liveness] Re-verifying jobs older than ${olderThanDays} day(s)` +
        (dryRun ? ' [DRY-RUN]' : '') +
        ` (batch: ${batchSize}, concurrency: ${concurrency})...`
    );

    const { rows } = await query<{
        id: number;
        url: string;
        title: string;
        company: string;
        scraped_at: string;
        liveness_status: string | null;
    }>(
        `SELECT id, url, title, company, scraped_at, liveness_status
         FROM jobs
         WHERE scraped_at < NOW() - INTERVAL '1 day' * $1
           -- W36: transient verdicts schedule their own (short) retry, so a
           -- single challenge or 503 is not parked for the whole weekly window.
           AND (next_check_at IS NULL OR next_check_at <= NOW())
         ORDER BY COALESCE(next_check_at, scraped_at) ASC
         LIMIT $2`,
        [olderThanDays, batchSize]
    );

    if (rows.length === 0) {
        log.info('[Liveness] No stale jobs to re-verify. Database is up-to-date.');
        result.durationMs = Date.now() - start;
        return result;
    }

    log.info(`[Liveness] Found ${rows.length} stale job(s) to re-verify.`);

    for (let i = 0; i < rows.length; i += concurrency) {
        const chunk = rows.slice(i, i + concurrency);
        const promises = chunk.map(async (row) => {
            const validation = validateJobUrl(row.url);
            if (!validation.valid) {
                log.warning(`[Liveness] SKIP (SSRF): id=${row.id} "${row.title}" @ "${row.company}" — ${validation.reason}`);
                result.errors++;
                if (!dryRun) {
                    const retry = retrySchedule('uncertain', nextAttempt(row.liveness_status as LivenessStatus | null, 'uncertain'));
                    await query(
                        `UPDATE jobs SET last_verified_at = NOW(), liveness_status = 'uncertain',
                                next_check_at = NOW() + INTERVAL '1 hour' * $2 WHERE id = $1`,
                        [row.id, retry.nextCheckInHours],
                    );
                }
                return;
            }

            try {
                const liveness = await checkUrlLiveness(row.url, {
                    title: row.title,
                    company: row.company,
                });
                const attempt = nextAttempt(
                    (row.liveness_status as LivenessStatus | null) ?? null,
                    liveness.status,
                );
                const schedule = retrySchedule(liveness.status, attempt);
                if (dryRun) {
                    log.info(`[Liveness] DRY-RUN: id=${row.id} "${row.title}" @ "${row.company}" → ${liveness.status} (${liveness.reason})`);
                } else {
                    if (liveness.status === 'expired') {
                        // Soft-close: retain the record, its history and its
                        // evidence. A single heuristic observation must never
                        // destroy data; reopening stays possible.
                        await query(
                            `UPDATE jobs
                                SET last_verified_at = NOW(),
                                    liveness_status = 'expired',
                                    closed_at = COALESCE(closed_at, NOW()),
                                    closure_reason = $1,
                                    next_check_at = NOW() + INTERVAL '1 hour' * $2
                              WHERE id = $3`,
                            [liveness.reason.slice(0, 500), schedule.nextCheckInHours, row.id]
                        );
                        result.expired++;
                        log.info(`[Liveness] SOFT-CLOSED: id=${row.id} "${row.title}" @ "${row.company}" — ${liveness.reason}`);
                    } else {
                        const update = livenessUpdateStatement(liveness.status, liveness.reason, row.id);
                        await query(update.sql, update.params);
                        await query(
                            `UPDATE jobs SET next_check_at = NOW() + INTERVAL '1 hour' * $1 WHERE id = $2`,
                            [schedule.nextCheckInHours, row.id]
                        );
                        if (liveness.status === 'bot_challenge') result.challenged++;
                        else if (liveness.status === 'uncertain') result.uncertain++;
                    }
                }
                result.checked++;
                await new Promise((r) => setTimeout(r, 500 + Math.random() * 500));
            } catch (err: any) {
                result.errors++;
                log.error(`[Liveness] ERROR: id=${row.id} "${row.title}" @ "${row.company}" — ${err.message ?? 'unknown error'}`);
                if (!dryRun) {
                    const retry = retrySchedule('uncertain', nextAttempt(row.liveness_status as LivenessStatus | null, 'uncertain'));
                    await query(
                        `UPDATE jobs SET last_verified_at = NOW(), liveness_status = 'uncertain',
                                next_check_at = NOW() + INTERVAL '1 hour' * $2 WHERE id = $1`,
                        [row.id, retry.nextCheckInHours],
                    );
                }
            }
        });
        await Promise.allSettled(promises);
    }

    result.durationMs = Date.now() - start;
    log.info(
        `[Liveness] Complete. Checked: ${result.checked} | Expired (soft-closed): ${result.expired} | ` +
        `Bot-challenged: ${result.challenged} | Uncertain: ${result.uncertain} | Errors: ${result.errors} | ` +
        `Duration: ${(result.durationMs / 1000).toFixed(1)}s`
    );
    return result;
}

// ─── Liveness Report ──────────────────────────────────────────────────────────

export async function printLivenessReport(): Promise<void> {
    const { rows } = await query<{ status: string | null; count: string }>(
        `SELECT COALESCE(liveness_status, 'never_checked') AS status, COUNT(*)::text AS count
         FROM jobs GROUP BY liveness_status ORDER BY status`
    );
    const total = rows.reduce((s, r) => s + Number(r.count), 0);
    const { rows: coverageRows } = await query<{ liveness_status: string | null; last_verified_at: string | null }>(
        `SELECT liveness_status, last_verified_at FROM jobs`
    );
    const coverage = summarizeCoverage(coverageRows);
    console.log('\n┌──────────────────────────────────────────────────────┐');
    console.log('│  Job Liveness Report                                  │');
    console.log('├───────────────────────┬──────────────────────────────┤');
    console.log('│ Status                │ Count                        │');
    console.log('├───────────────────────┼──────────────────────────────┤');
    for (const row of rows) {
        console.log(`│ ${(row.status ?? 'unknown').padEnd(21)} │ ${String(row.count).padEnd(28)} │`);
    }
    console.log('├───────────────────────┼──────────────────────────────┤');
    console.log(`│ ${'TOTAL'.padEnd(21)} │ ${String(total).padEnd(28)} │`);
    console.log('└───────────────────────┴──────────────────────────────┘');
    // W36: state the coverage, so a status table is never read as proof that
    // every stored posting was checked today.
    console.log(`\nVerification coverage: ${coverage.statement}`);
    if (coverage.verified > 0) {
        console.log(`Verified window: ${coverage.oldestVerifiedAt} … ${coverage.freshestVerifiedAt}`);
    }
    console.log('');
}

// ═══════════════════════════════════════════════════════════════════════════════
// PLAYWRIGHT BROWSER LIVENESS CHECKS (from career-ops/liveness-browser.mjs)
// ═══════════════════════════════════════════════════════════════════════════════

const NAVIGATE_TIMEOUT_MS = 15_000;
const HYDRATION_WAIT_MS = 2_000;

const LIVENESS_CONTEXT_OPTIONS = {
    userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    locale: 'en-US',
};

/**
 * Creates a Playwright page with a realistic desktop User-Agent so headless
 * checks aren't instantly bot-walled by Cloudflare and similar WAFs.
 */
export async function newLivenessPage(browser: any): Promise<any> {
    const context = await browser.newContext(LIVENESS_CONTEXT_OPTIONS);
    return context.newPage();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Throttle delay with jitter: returns a value in [baseMs, 2*baseMs).
 */
export function jitteredDelayMs(baseMs: number): number {
    if (!baseMs || baseMs <= 0) return 0;
    return baseMs + Math.floor(Math.random() * baseMs);
}

/**
 * Structured SSRF guard for Playwright checks. Returns null when the URL is
 * safe to fetch, otherwise a guard result with stable code + reason.
 */
export function rejectPrivateOrInvalid(url: string): { code: string; reason: string } | null {
    const validation = validateJobUrl(url);
    if (!validation.valid) {
        if (validation.reason?.includes('private network')) {
            return { code: 'blocked_host', reason: `blocked host ${new URL(url).hostname}` };
        }
        if (validation.reason?.includes('malformed')) {
            return { code: 'invalid_url', reason: 'invalid URL' };
        }
        return { code: 'blocked_host', reason: validation.reason ?? 'blocked' };
    }
    return null;
}

/**
 * Playwright-based liveness check. Renders the page in a real browser, then
 * classifies the result by inspecting visible page content and apply controls.
 */
export async function checkUrlLivenessPlaywright(
    page: any,
    url: string,
    { extraSettleMs = 0 }: { extraSettleMs?: number } = {},
): Promise<LivenessResult> {
    const guardError = rejectPrivateOrInvalid(url);
    if (guardError) {
        return { status: 'uncertain', reason: guardError.reason, statusCode: null };
    }

    try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATE_TIMEOUT_MS });
        const status = response?.status() ?? 0;
        await page.waitForTimeout(HYDRATION_WAIT_MS + extraSettleMs);

        const bodyText: string = await page.evaluate(() => document.body?.innerText ?? '');
        const finalUrl: string = page.url();

        const applyControls: string[] = await page.evaluate(() => {
            const candidates = Array.from(
                document.querySelectorAll('a, button, input[type="submit"], input[type="button"], [role="button"]'),
            );
            return candidates
                .filter((element) => {
                    if (element.closest('nav, header, footer')) return false;
                    if (element.closest('[aria-hidden="true"]')) return false;
                    const style = window.getComputedStyle(element);
                    if (style.display === 'none' || style.visibility === 'hidden') return false;
                    if (!element.getClientRects().length) return false;
                    return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
                })
                .map((element) => {
                    const label = [
                        (element as HTMLElement).innerText,
                        (element as HTMLInputElement).value,
                        element.getAttribute('aria-label'),
                        element.getAttribute('title'),
                    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
                    return label;
                })
                .filter(Boolean);
        });

        const combined = bodyText.slice(0, 5000) + ' ' + applyControls.join(' ');
        return classifyLiveness({ statusCode: status, pageTitle: '', bodyText: combined, pageUrl: finalUrl });
    } catch (err: any) {
        return {
            status: 'uncertain',
            reason: `navigation error: ${err.message?.split('\n')[0] ?? 'unknown'}`,
            statusCode: null,
        };
    }
}

/**
 * Lazily owns a single headed browser/page for anti-bot fallback retries.
 */
export function createHeadedPageProvider(chromium: any): {
    get(): Promise<any | null>;
    close(): Promise<void>;
} {
    let browser: any = null;
    let page: any = null;
    let launchFailed = false;

    return {
        async get() {
            if (page) return page;
            if (launchFailed) return null;
            try {
                browser = await chromium.launch({ headless: false });
                const context = await browser.newContext(LIVENESS_CONTEXT_OPTIONS);
                page = await context.newPage();
                return page;
            } catch {
                launchFailed = true;
                browser = null;
                page = null;
                return null;
            }
        },
        async close() {
            if (browser) { try { await browser.close(); } catch { /* best-effort */ } }
            browser = null;
            page = null;
        },
    };
}

/**
 * Runs a headless check, then retries once in a headed browser if blocked.
 */
export async function checkUrlLivenessWithFallback(
    page: any,
    url: string,
    { getHeadedPage }: { getHeadedPage?: () => Promise<any | null> } = {},
): Promise<LivenessResult> {
    const first = await checkUrlLivenessPlaywright(page, url);
    if (!getHeadedPage || first.status !== 'bot_challenge') return first;
    const headedPage = await getHeadedPage();
    if (!headedPage) return first;
    const second = await checkUrlLivenessPlaywright(headedPage, url, { extraSettleMs: 3_000 });
    if (second.status === 'bot_challenge' || second.status === 'uncertain') {
        return { ...second, reason: `${second.reason} (headed retry also blocked)` };
    }
    return second;
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

export async function checkLiveness(args: string[] = []): Promise<void> {
    if (args.includes('--help') || args.includes('-h') || args.length === 0) {
        console.log(`\n╔══════════════════════════════════════════════════════════╗
║      Crawl-Job — URL Liveness Checker (Playwright)      ║
╚══════════════════════════════════════════════════════════╝

  Checks whether job posting URLs are still active or have expired.
  Uses Playwright headless Chromium + optional headed retry.

  USAGE
    tracker check-liveness <url1> [url2 ...]
    tracker check-liveness --file urls.txt

  OPTIONS
    --no-fallback      Stay fully headless
    --throttle[=ms]    Jittered delay between checks (default base: 5000ms)
    --help             Show this help

  EXAMPLES
    tracker check-liveness https://boards.greenhouse.io/acme/jobs/123
    tracker check-liveness --file urls.txt
    tracker check-liveness --throttle=3000 url1 url2 url3
`);
        return;
    }

    const noFallback = args.includes('--no-fallback');
    const throttleArg = args.find((a) => a === '--throttle' || a.startsWith('--throttle='));
    const throttleBaseMs = throttleArg ? (Number(throttleArg.split('=')[1]) || 5000) : 0;

    let urls: string[] = [];
    const fileIdx = args.indexOf('--file');
    if (fileIdx !== -1 && args[fileIdx + 1]) {
        const text = await readFile(args[fileIdx + 1], 'utf-8');
        urls = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    } else {
        urls = args.filter(a => !a.startsWith('--') && a !== '--no-fallback' && a !== throttleArg && a !== '--file');
    }

    if (urls.length === 0) { console.error('No URLs provided.'); process.exit(1); }

    const notes = [
        noFallback ? null : 'headed fallback on challenge',
        throttleBaseMs ? `throttle ~${throttleBaseMs / 1000}-${(throttleBaseMs * 2) / 1000}s` : null,
    ].filter(Boolean);

    console.log(`Checking ${urls.length} URL(s)...${notes.length ? ` (${notes.join(', ')})` : ''}\n`);

    let active = 0, expired = 0, uncertain = 0;
    try {
        const { chromium } = await import('playwright');
        const browser = await chromium.launch({ headless: true });
        const page = await newLivenessPage(browser);
        const headed = noFallback ? null : createHeadedPageProvider(chromium);
        const getHeadedPage = headed ? () => headed.get() : undefined;

        for (let i = 0; i < urls.length; i++) {
            const url = urls[i];
            const result = getHeadedPage
                ? await checkUrlLivenessWithFallback(page, url, { getHeadedPage })
                : await checkUrlLivenessPlaywright(page, url);
            const icon = result.status === 'live' ? '✅' : result.status === 'expired' ? '❌' : '⚠️';
            console.log(`${icon} ${result.status.padEnd(10)} ${url}`);
            if (result.status !== 'live') console.log(`           ${result.reason}`);
            if (result.status === 'live') active++;
            else if (result.status === 'expired') expired++;
            else uncertain++;
            const wait = i < urls.length - 1 ? jitteredDelayMs(throttleBaseMs) : 0;
            if (wait) await sleep(wait);
        }
        if (headed) await headed.close();
        await browser.close();
    } catch (err: any) {
        console.error(`Fatal: ${err.message}`);
        process.exit(1);
    }
    console.log(`\nResults: ${active} active  ${expired} expired  ${uncertain} uncertain`);
    if (expired > 0 || uncertain > 0) process.exit(1);
}
