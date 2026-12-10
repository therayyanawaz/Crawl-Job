/**
 * src/main.ts
 *
 * ENTRY POINT — Crawl-Job with Tiered Strategy
 *
 * PROXY-AWARE STRATEGY
 * ─────────────────────
 *  1. Paid/residential proxies (detected by URL pattern) → Run ALL tiers including
 *     headless Playwright with aggressive resource blocking for stealth + speed.
 *  2. Free proxies → Run Tiers 1-3 (HTTP/API only). Tier 4 headless ONLY runs
 *     if Tiers 1-3 yield insufficient data, with conservative concurrency.
 *
 * LOGGING
 * ───────
 *  • log.txt is truncated (overwritten) at the start of every run.
 *  • All stdout/stderr is mirrored to log.txt in real-time.
 *
 * DATABASE
 * ────────
 *  • All data is inserted into the `crawl_job` database via PostgreSQL.
 */

import { PlaywrightCrawler, ProxyConfiguration, Session, SessionPool, playwrightBrowserPool, log } from 'crawlee';
import { router } from './routes.js';
import { fetchAllFreeProxies } from './utils/freeProxyFetcher.js';
import { validateProxies, revalidatePool, ValidatedProxy } from './utils/proxyValidator.js';
import { initDedupStore, closeDedupStore } from './utils/dedupStore.js';
import { logDedupSummary } from './utils/dedup.js';
import {
    initMetrics, closeMetrics, logMetricsSummary,
    recordRequestStarted, recordRequestSuccess, recordRequestFailed,
    recordRateLimitHit, recordProxyFailure,
    recordJobExtracted, recordJobDeduplicated, recordJobStored, recordJobPersistenceFailed,
} from './utils/metrics.js';
import { logHealthReport, writeHealthReport } from './utils/healthCheck.js';
import { sendAlert, alertOnHealthReport, sendStartupAlert, sendCompletionAlert } from './utils/alerts.js';
import { proxyPool } from './utils/proxyPool.js';
import {
    init as initDomainQueue,
    acquire,
    release,
    startCooldown,
    cleanup as cleanupDomainQueue,
} from './utils/domainQueue.js';
import {
    getRateLimitConfig,
    getDelayForDomain,
    extractDomain,
    isOffHoursIST,
} from './config/rateLimits.js';
import {
    detectRateLimitByStatus,
    isBlocked,
    handleViolation,
    recordSuccess,
} from './utils/rateLimitHandler.js';
import {
    printCurrentStatus,
    printViolationHistory,
    printRecommendations,
    exportReport,
} from './utils/rateLimitMonitor.js';
import { pingDb, closeDb } from './utils/db.js';
import { countJobsInDb, isDurableOutcome } from './utils/jobStore.js';
import { persistWithRetry } from './utils/resilientPersist.js';
import { createLifecycle, EXIT_CODES } from './utils/lifecycle.js';
import { recordFailure } from './utils/persistenceDeadLetter.js';
import { acquireSingleWriter } from './utils/runLock.js';
import type { StorableJob } from './utils/jobStore.js';
import { runOrchestrator } from './orchestrator.js';
import { initFileLogger, closeFileLogger, initJsonLogger, closeJsonLogger, logStructured } from './utils/fileLogger.js';
import { createRunContext } from './utils/runContext.js';
import { isDuplicateJob, markJobAsStored } from './utils/dedup.js';
import type { SearchQuery, RawJobListing } from './sources/types.js';
import { fetchHimalayasRss } from './sources/himalayasRss.js';
import { initLLM } from './utils/llmSetup.js';
import { detectPaidProxy } from './utils/proxyUtils.js';
import { ensureRequestInterception, validateUrlForNavigation } from './utils/requestInterception.js';
import { getRequestLatencyMs, markRequestStart } from './utils/requestTiming.js';
import {
    enqueuePersistenceTask,
    drainPersistenceQueue,
    getPersistConcurrency,
    getPersistenceQueueStats,
} from './utils/persistenceQueue.js';
import { decideHeadlessLaunch } from './utils/headlessDecision.js';
import 'dotenv/config';
import { isDirectExecution } from './utils/entrypoint.js';
import { env } from './config/env.js';

// ─── Global tracker: how many jobs came from APIs (for health check) ──────────
let apiJobsCount = 0;
export function getApiJobsCount(): number { return apiJobsCount; }

// ─── File Logger (MUST be first — truncates log.txt) ──────────────────────────
initFileLogger();

// ─── Logging ──────────────────────────────────────────────────────────────────
const isVerbose = process.argv.includes('--verbose') || process.argv.includes('-v');
if (isVerbose) {
    env.CRAWLEE_LOG_LEVEL = 'DEBUG';
}

log.setLevel(
    env.CRAWLEE_LOG_LEVEL
        ? (log.LEVELS as any)[env.CRAWLEE_LOG_LEVEL.toUpperCase()] ?? log.LEVELS.INFO
        : log.LEVELS.INFO
);

// ─── Constants ────────────────────────────────────────────────────────────────

const PROXY_MIN_COUNT = env.PROXY_MIN_COUNT;
const PROXY_REFRESH_INTERVAL_MS = env.PROXY_REFRESH_INTERVAL_MINUTES * 60_000;
const ENABLE_RATE_LIMITING = env.ENABLE_DOMAIN_RATE_LIMITING;

const STATUS_REPORT_INTERVAL_MS = 10 * 60_000;
const HEALTH_CHECK_INTERVAL_MS = env.HEALTH_CHECK_INTERVAL_MS;

// ─── Search Queries ───────────────────────────────────────────────────────────

function getSearchQueries(): SearchQuery[] {
    const queriesEnv = env.SEARCH_QUERIES;
    if (queriesEnv) {
        try {
            return JSON.parse(queriesEnv);
        } catch {
            log.warning('[Config] Could not parse SEARCH_QUERIES JSON. Using defaults.');
        }
    }

    return [
        { keywords: 'software developer fresher', location: 'India', maxResults: 50 },
        { keywords: 'software engineer intern', location: 'India', maxResults: 50 },
        { keywords: 'web developer junior', location: 'India', maxResults: 30 },
        { keywords: 'data analyst fresher', location: 'India', maxResults: 30 },
    ];
}

// ─── Sleep Helper ─────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function markDomainSlotAcquired(request: any, domain: string, leaseId: string | null): void {
    request.userData = request.userData ?? {};
    request.userData.__domainQueueDomain = domain;
    request.userData.__domainQueueLease = leaseId;
    request.userData.__domainQueueAcquired = true;
}

async function releaseDomainSlotIfAcquired(request: any): Promise<void> {
    const userData = request?.userData;
    if (!userData?.__domainQueueAcquired || !userData.__domainQueueDomain) {
        return;
    }

    // W24: release the exact lease that was granted, not "a" slot.
    release(userData.__domainQueueLease ?? null);
    userData.__domainQueueAcquired = false;
    userData.__domainQueueLease = null;
}

// ─── Proxy Bootstrap ──────────────────────────────────────────────────────────

async function buildProxyPool(): Promise<ValidatedProxy[]> {
    let realIp: string | undefined;
    try {
        const { gotScraping } = await import('got-scraping');
        const r = await gotScraping({
            url: 'https://httpbin.org/ip',
            responseType: 'json',
            timeout: { request: 5000 },
        });
        realIp = (r.body as any)?.origin;
        log.info(`Real server IP detected: ${realIp}`);
    } catch {
        log.warning('Could not detect real IP — anonymity filtering disabled.');
    }

    const validationOpts = {
        testUrl: 'https://httpbin.org/ip',
        timeoutMs: 10000,
        maxResponseTimeMs: 8000,
        realIp,
    };

    const manualRaw = (env.PROXY_URLS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    let validPool: ValidatedProxy[] = [];

    if (manualRaw.length > 0) {
        log.info(`Validating ${manualRaw.length} manually-configured proxies…`);
        const asRaw = manualRaw.map((url) => {
            const parsed = new URL(url);
            return {
                host: parsed.hostname,
                port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
                protocol: parsed.protocol.replace(':', '') as any,
                source: 'manual',
                username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
                password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
            };
        });
        validPool = await validateProxies(asRaw, validationOpts, 10);
        log.info(`Manual proxies passing validation: ${validPool.length}/${manualRaw.length}`);
    }

    if (validPool.length < PROXY_MIN_COUNT) {
        log.info(
            `Pool has ${validPool.length} proxies (min ${PROXY_MIN_COUNT}). Fetching free lists…`
        );
        const freeRaw = await fetchAllFreeProxies();
        const freeValid = await validateProxies(freeRaw, validationOpts, 20);
        const existing = new Set(validPool.map((p) => p.url));
        for (const fp of freeValid) {
            if (!existing.has(fp.url)) validPool.push(fp);
        }
        log.info(`Combined pool after top-up: ${validPool.length} proxies.`);
    }

    if (validPool.length < PROXY_MIN_COUNT) {
        log.error(
            `Only ${validPool.length} proxies found (need ${PROXY_MIN_COUNT}). ` +
            'Add paid proxies to PROXY_URLS or retry later.'
        );
        process.exit(1);
    }

    return validPool;
}

// ─── Headless Crawler (Tier 2) ────────────────────────────────────────────────

/**
 * Runs the Playwright-based headless crawler.
 *
 * PRIMARY TARGETS: Cutshort, Foundit, Shine, TimesJobs, Wellfound (always active)
 * OPTIONAL:        Indeed, LinkedIn (env-gated: ENABLE_INDEED / ENABLE_LINKEDIN)
 *
 * STEALTH AUTOMATION FEATURES:
 *  • Browser fingerprint randomisation
 *  • Resource blocking (analytics, tracking always; images/fonts for paid proxies)
 *  • Random viewport sizes
 *  • Cookie domain isolation (fixes SessionPool contamination)
 *  • Human-like delays
 *  • Session retirement on 403/429
 *  • Domain-specific concurrency and rate limits
 */
async function runHeadlessCrawler(
    validPool: ValidatedProxy[],
    hasPaidProxy: boolean
): Promise<void> {
    log.info('\n' + '═'.repeat(60));
    log.info(`  TIER 2: HEADLESS BROWSER SCRAPING`);
    log.info(`  Targets: Cutshort ✓ | Foundit ✓ | Shine ✓ | TimesJobs ✓ | Wellfound ✓`);
    const enableIndeed = env.ENABLE_INDEED;
    const enableLinkedin = env.ENABLE_LINKEDIN;
    if (enableIndeed) log.info(`  Indeed: ENABLED (ENABLE_INDEED=true)`);
    if (enableLinkedin) log.info(`  LinkedIn: ENABLED (ENABLE_LINKEDIN=true)`);
    if (enableLinkedin && !env.LINKEDIN_COOKIE) {
        log.warning(`  WARN: LinkedIn crawl enabled but no LINKEDIN_COOKIE env var set — will return 0 cards`);
    }
    log.info(`  Mode: ${hasPaidProxy ? 'AGGRESSIVE (paid proxy — resource blocking ON)' : 'CONSERVATIVE (free proxy — stealth mode)'}`);
    log.info('═'.repeat(60) + '\n');

    // W25: selection reads the live pool, so rotation and crawling cannot diverge.
    proxyPool.replaceAll(validPool.map((p) => p.url));
    log.info(`[Proxy] Pool seeded with ${proxyPool.size} proxies.`);
    // Crawlee v4: proxies live on the session pool. Each new session draws a
    // proxy from the live pool; its URL is remembered by session id so session
    // retirement crediting (failures) reads the same value.
    const proxyConfiguration = new ProxyConfiguration({
        newUrlFunction: () => {
            const chosen = proxyPool.choose();
            if (!chosen) {
                log.warning('[Proxy] No proxy currently available — session will go direct.');
                return null;
            }
            return chosen;
        },
    });
    const sessionPool = new SessionPool({
        maxPoolSize: Math.max(validPool.length * 3, 30),
        sessionOptions: {
            maxUsageCount: hasPaidProxy ? 30 : 10,  // paid proxies can sustain more reuse
            maxErrorScore: 2,
        },
        createSessionFunction: async (opts) => new Session({
            ...opts?.sessionOptions,
            proxyInfo: await proxyConfiguration.newProxyInfo(),
        }),
    });

    // ── Background timers ─────────────────────────────────────────────────────

    const proxyTimer = setInterval(async () => {
        const before = proxyPool.stats();
        log.info(
            `[Scheduler] Proxy health: ${before.available}/${before.total} available, ` +
            `${before.down} quarantined, ${before.dropped} dropped.`
        );
        // Health comes from real traffic; the timed pass only replenishes what is missing.
        if (!proxyPool.needsRefill()) return;

        log.info(`[Scheduler] Pool below minimum (${before.available} < ${PROXY_MIN_COUNT}) — fetching fresh proxies…`);
        try {
            const freshRaw = await fetchAllFreeProxies();
            const freshValid = await validateProxies(freshRaw, { timeoutMs: 10000, maxResponseTimeMs: 8000 }, 20);
            const added = proxyPool.add(freshValid.map((p) => p.url));
            log.info(`[Scheduler] Added ${added} prox(y|ies); pool now ${proxyPool.availableCount()} available.`);
        } catch (err: any) {
            log.warning(`[Scheduler] Proxy replenishment failed: ${err?.message ?? err}`);
        }
        if (proxyPool.availableCount() < PROXY_MIN_COUNT) {
            recordProxyFailure();
            await sendAlert('critical', 'Proxy pool critically low after replenishment', {
                poolSize: proxyPool.availableCount(), minimum: PROXY_MIN_COUNT,
            });
        }
    }, PROXY_REFRESH_INTERVAL_MS);
    proxyTimer.unref();

    const monitorTimer = setInterval(async () => {
        await printCurrentStatus();
        printViolationHistory();
        await printRecommendations();
    }, STATUS_REPORT_INTERVAL_MS);

    const healthTimer = setInterval(async () => {
        logMetricsSummary();
        const report = logHealthReport();
        writeHealthReport(report);
        await alertOnHealthReport(report);
    }, HEALTH_CHECK_INTERVAL_MS);

    // ── Concurrency strategy ──────────────────────────────────────────────────
    // Paid proxy → up to 5 concurrent pages (fast, distributed IPs)
    // Free proxy → max 2 (avoid burning cheap IPs)
const maxConcurrency = hasPaidProxy
        ? Math.min(env.HEADLESS_MAX_CONCURRENCY, validPool.length)
        : Math.min(2, validPool.length);

    // ── Random viewport pool (anti-fingerprint) ───────────────────────────────
    const viewports = [
        { width: 1920, height: 1080 },
        { width: 1366, height: 768 },
        { width: 1440, height: 900 },
        { width: 1536, height: 864 },
        { width: 1280, height: 720 },
    ];

    // Crawlee v4: a supplied browser pool is borrowed (the crawler does not
    // tear it down), so launch options move into the factory and both pools
    // are disposed after the run.
    const browserPool = playwrightBrowserPool({
        headless: true,
        useFingerprints: true,
        launchContext: {
            launchOptions: {
                args: [
                    '--disable-gpu',
                    '--disable-dev-shm-usage',
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-accelerated-2d-canvas',
                    '--disable-web-security',
                    '--disable-blink-features=AutomationControlled',
                ],
            },
        },
    });
    const crawler = new PlaywrightCrawler({
        requestHandler: router,
        browserPool,
        sessionPool,

        maxConcurrency,
        minConcurrency: 1,
        maxRequestRetries: hasPaidProxy ? 5 : 2,
        requestHandlerTimeoutSecs: 120,
        // v4 times navigation separately from the handler. The slowest sites
        // get the 60 s navigation budget below; this covers hooks + navigation.
        navigationTimeoutSecs: 120,

        // ── Pre-Navigation Hook ───────────────────────────────────────────────
        preNavigationHooks: [
            async ({ request, log: hookLog, page, session, gotoOptions }) => {
                recordRequestStarted();

                // ── SSRF GUARD: Validate URL before navigation ─────────────────────
                // Prevent Playwright from ever opening a page on a private/internal network.
                // This is the first line of defense — if a job listing page redirects to an
                // internal IP (e.g., 169.254.169.254 for cloud metadata), this catches it
                // before the browser loads any content.
                const ssrfError = validateUrlForNavigation(request.url);
                if (ssrfError !== null) {
                    hookLog.error(`[SSRF] Blocked navigation to ${request.url}: ${ssrfError}`);
                    throw new Error(`SSRF guard blocked navigation: ${ssrfError}`);
                }

                // ── PART 3 FIX: Cookie domain isolation ──────────────────────────
                // Prevent SessionPool from leaking cross-domain cookies
                // (e.g. Indeed cookies going to LinkedIn requests)
                try {
                    const requestHost = new URL(request.url).hostname;
                    const cookies = await page.context().cookies();
                    const foreignCookies = cookies.filter(
                        (c: { domain?: string }) => c.domain && !requestHost.endsWith(c.domain.replace(/^\./, ''))
                    );
                    if (foreignCookies.length > 0) {
                        hookLog.debug(`[CookieFix] Clearing ${foreignCookies.length} cross-domain cookies for ${requestHost}`);
                        await page.context().clearCookies();
                        const validCookies = cookies.filter(
                            c => !c.domain || requestHost.endsWith(c.domain.replace(/^\./, ''))
                        );
                        if (validCookies.length > 0) {
                            await page.context().addCookies(validCookies);
                        }
                    }
                } catch {
                    // Cookie isolation is best-effort — don't crash the request
                }

                // Anti-detection: randomise viewport per page
                const vp = viewports[Math.floor(Math.random() * viewports.length)];
                await page.setViewportSize(vp);

                // Anti-detection: override navigator.webdriver
                await page.addInitScript(() => {
                    Object.defineProperty(navigator, 'webdriver', { get: () => false });
                    Object.defineProperty(navigator, 'plugins', {
                        get: () => [1, 2, 3, 4, 5],
                    });
                    Object.defineProperty(navigator, 'languages', {
                        get: () => ['en-US', 'en'],
                    });
                });

                // Resource blocking (idempotent): register request interception once per page.
                // The route handler includes SSRF protection for sub-resource requests.
                try {
                    await ensureRequestInterception(page as any, hasPaidProxy);
                } catch {
                    // page.route can fail if context is already closed — safe to ignore
                }

                if (!ENABLE_RATE_LIMITING) {
                    markRequestStart(request);
                    return;
                }

                const domain = extractDomain(request.url);
                const config = getRateLimitConfig(domain);

                const gateStart = Date.now();
                const gateTimeoutMs = 2 * 60_000;
                let admission = await acquire(domain, { leaseMs: 5 * 60_000 });
                while (!admission.granted) {
                    if (Date.now() - gateStart > gateTimeoutMs) {
                        hookLog.warning(
                            `[RateLimit] Gate timeout for ${domain} after 2 min (${admission.reason}). Proceeding anyway.`
                        );
                        break;
                    }
                    await sleep(Math.max(250, Math.min(admission.retryAfterMs, 5_000)));
                    admission = await acquire(domain, { leaseMs: 5 * 60_000 });
                }
                markDomainSlotAcquired(request, domain, admission.leaseId);

                try {
                    // Free proxies get 2x the delay to avoid triggering blocks
                    const baseDelay = getDelayForDomain(domain);
                    const actualDelay = hasPaidProxy ? baseDelay : baseDelay * 2;
                    hookLog.info(
                        `[RateLimit] ${domain} (${config.riskLevel}) — ` +
                        `waiting ${(actualDelay / 1000).toFixed(1)}s before navigation ` +
                        `(${hasPaidProxy ? 'paid' : 'free'} proxy mode).`
                    );
                    await sleep(actualDelay);

                    const navTimeout =
                        config.riskLevel === 'HIGH' ? 60_000 :
                            config.riskLevel === 'MEDIUM' ? 45_000 : 30_000;
                    (gotoOptions as { timeout?: number }).timeout = navTimeout;
                    (gotoOptions as { waitUntil?: string }).waitUntil = 'domcontentloaded';
                    markRequestStart(request);
                } catch (err) {
                    await releaseDomainSlotIfAcquired(request);
                    throw err;
                }
            },
        ],

        // ── Post-Navigation Hook ──────────────────────────────────────────────
        postNavigationHooks: [
            async ({ request, response, page, log: hookLog, session }) => {
                try {
                    const latencyMs = getRequestLatencyMs(request);
                    recordRequestSuccess(latencyMs ?? undefined);

                    // W25: credit the session's proxy (v4 assigns proxies per session).
                    const usedProxy = (session as { proxyInfo?: { url?: string } } | undefined)?.proxyInfo?.url;
                    if (usedProxy) {
                        const badStatus = response ? (detectRateLimitByStatus(response) || [403, 407].includes(response.status())) : false;
                        const pageBlocked = page ? await isBlocked(page).catch(() => false) : false;
                        if (badStatus || pageBlocked) proxyPool.recordFailure(usedProxy);
                        else proxyPool.recordSuccess(usedProxy);
                    }

                    if (!ENABLE_RATE_LIMITING) return;

                    const domain = extractDomain(request.url);

                    if (response && detectRateLimitByStatus(response)) {
                        recordRateLimitHit();
                        await handleViolation(domain, 'HTTP rate-limit/block', response.status());
                        return;
                    }

                    const blocked = await isBlocked(page);
                    if (blocked) {
                        recordRateLimitHit();
                        await handleViolation(domain, 'Soft block / CAPTCHA detected', null);
                        return;
                    }

                    recordSuccess(domain);
                } finally {
                    await releaseDomainSlotIfAcquired(request);
                }
            },
        ],

        // ── Failed Request Handler (STRATEGY.md § 6 Error Rules) ────────────────
        failedRequestHandler: async ({ request, response, log: reqLog, session }) => {
            try {
                const domain = extractDomain(request.url);
                const status = response?.status();

                recordRequestFailed();

                // Rule 1: Soft block (429 Too Many Requests)
                if (status === 429) {
                    reqLog.warning(`[${domain}] Rate limited (429) — backing off ${request.retryCount} min`);
                    // W24: the whole domain cools down, so parallel requests stop
                    // hammering a host that already said no.
                    startCooldown(domain, 60_000);
                    if (session) session.markBad();
                    recordRateLimitHit();
                    await handleViolation(domain, `HTTP 429 rate-limit`, status);
                }

                // Rule 2: Hard block (403 Forbidden)
                else if (status === 403) {
                    reqLog.error(`[${domain}] Hard blocked (403) — flagging for proxy escalation`);
                    startCooldown(domain, 5 * 60_000);
                    if (session) session.markBad();
                    recordRateLimitHit();
                    request.userData.needsResidentialProxy = true;
                    await handleViolation(domain, `HTTP 403 hard block on final retry`, status);
                }

                // Rule 3: Proxy auth failure
                else if (status === 407) {
                    reqLog.warning(`[${domain}] Proxy authentication required for ${request.url}.`);
                    recordProxyFailure();
                }

                // Rule 4: Empty / malformed response
                else if (!status || status >= 500) {
                    reqLog.error(
                        `[${domain}] Request permanently failed ` +
                        `(HTTP ${status ?? 'timeout/network'}): ${request.url}`
                    );
                }

                else {
                    reqLog.warning(`[${domain}] Unexpected status ${status}: ${request.url}`);
                }
            } finally {
                await releaseDomainSlotIfAcquired(request);
            }
        },
    });

    // ── Seed headless URLs — PRIMARY targets: Cutshort, Foundit, Shine, TimesJobs, Wellfound ─────────
    const seedUrls: Array<{ url: string; label: string }> = [
        // Cutshort.io
        { url: 'https://cutshort.io/jobs?keywords=software+developer&experience=0-1', label: 'CUTSHORT_HUB' },
        { url: 'https://cutshort.io/jobs?keywords=software+engineer+intern&experience=0-1', label: 'CUTSHORT_HUB' },
        // Foundit.in (ex-Monster India)
        { url: 'https://www.foundit.in/srp/results?query=software+developer+fresher&location=India', label: 'FOUNDIT_HUB' },
        { url: 'https://www.foundit.in/srp/results?query=software+engineer+intern&location=India', label: 'FOUNDIT_HUB' },
        // Shine.com
        { url: 'https://www.shine.com/job-search/fresher-software-developer-jobs/?q=software+developer&experience=0', label: 'SHINE_HUB' },
        { url: 'https://www.shine.com/job-search/software-engineer-intern-jobs/?q=software+engineer+intern&experience=0', label: 'SHINE_HUB' },
        // TimesJobs
        { url: 'https://www.timesjobs.com/candidate/job-search.html?searchType=personalizedSearch&from=submit&txtKeywords=software+developer&txtLocation=&sequence=1&startPage=1', label: 'TIMESJOBS_HUB' },
        { url: 'https://www.timesjobs.com/candidate/job-search.html?searchType=personalizedSearch&from=submit&txtKeywords=software+engineer+intern&txtLocation=&sequence=1&startPage=1', label: 'TIMESJOBS_HUB' },
        // Wellfound
        { url: 'https://wellfound.com/jobs', label: 'WELLFOUND_HUB' },
    ];

    // ── OPTIONAL targets (env-gated) ──────────────────────────────────────────
    if (enableIndeed) {
        seedUrls.push(
            { url: 'https://in.indeed.com/jobs?q=software+developer+fresher&l=India&sort=date', label: 'INDEED_HUB' },
            { url: 'https://in.indeed.com/jobs?q=software+engineer+intern&l=India&sort=date', label: 'INDEED_HUB' },
        );
    }
    if (enableLinkedin) {
        seedUrls.push(
            { url: 'https://www.linkedin.com/jobs/search/?keywords=software+developer+fresher&location=India&sortBy=DD', label: 'LINKEDIN_HUB' },
            { url: 'https://www.linkedin.com/jobs/search/?keywords=software+engineer+intern&location=India&sortBy=DD', label: 'LINKEDIN_HUB' },
        );
    }

    const activeTargets = ['Cutshort', 'Foundit', 'Shine', 'TimesJobs', 'Wellfound'];
    if (enableIndeed) activeTargets.push('Indeed');
    if (enableLinkedin) activeTargets.push('LinkedIn');
    log.info(`[Headless] Seeding ${seedUrls.length} start URLs for: ${activeTargets.join(', ')}`);
    await crawler.addRequests(seedUrls);

    try {
        await crawler.run();
    } finally {
        clearInterval(proxyTimer);
        clearInterval(monitorTimer);
        clearInterval(healthTimer);
        // Borrowed pools are ours to shut down (Crawlee v4).
        await browserPool.destroy().catch(() => {});
        await sessionPool.teardown().catch(() => {});
    }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function runCrawler() {
    // W11: an optional hard deadline bounds the whole run. 0 disables it.
    const deadlineMs = Number(process.env.CRAWL_DEADLINE_MS ?? 0);
    const runDeadlineAt = Number.isFinite(deadlineMs) && deadlineMs > 0
        ? Date.now() + deadlineMs
        : Number.POSITIVE_INFINITY;
    // Declared single-writer mode. A crash releases the session lock, so the
    // next run is not stuck; a live second process is refused before it reads
    // or writes anything.
    let writerLock: Awaited<ReturnType<typeof acquireSingleWriter>> | null = null;
    try {
        writerLock = await acquireSingleWriter('crawl');
    } catch (err: any) {
        log.error(`[Main] ✗ Could not acquire the writer lock: ${err?.message ?? err}`);
        process.exitCode = 3;
        return;
    }
    if (!writerLock.acquired) {
        log.error('[Main] ✗ Another crawl process holds the writer lock. Refusing to start (single-writer mode).');
        process.exitCode = 3;
        return;
    }

    const ctx = createRunContext();
    process.env.CRAWL_RUN_ID = ctx.runId;
    initJsonLogger(ctx.runId);
    const enableIndeed = env.ENABLE_INDEED;
    const enableLinkedin = env.ENABLE_LINKEDIN;

    log.info('╔══════════════════════════════════════════════════════════════╗');
    log.info('║  Crawl-Job — Multi-Platform, API-First, Tiered Strategy  ║');
    log.info('╚══════════════════════════════════════════════════════════════╝');

    // Part 5: Active sources status line
    const srcStatus = [
        'HimalayasRSS✓',
        'Cutshort✓', 'Foundit✓', 'Shine✓', 'TimesJobs✓', 'Wellfound✓',
        `LinkedIn${enableLinkedin ? '✓' : '✗'}`,
        `Indeed${enableIndeed ? '✓' : '✗'}`,
        'Ollama-LLM(pending)',
    ];
    log.info(`[Sources] Active: ${srcStatus.join(' | ')}`);

    log.info(`Rate limiting : ${ENABLE_RATE_LIMITING ? 'ENABLED ✓' : 'DISABLED ⚠'}`);
    log.info(`IST off-hours : ${isOffHoursIST() ? 'YES — optimal crawl window' : 'NO — delays doubled for HIGH-risk domains'}`);
    log.info(`Database      : ${env.PGDATABASE}`);
    log.info(`Log file      : log.txt (truncated for this run)`);

    const hasPaidProxy = detectPaidProxy();
    log.info(`Proxy mode    : ${hasPaidProxy ? 'PAID ✓ (Headless always enabled)' : 'FREE/UNKNOWN (Headless conditional)'}`);
    log.info(`Ollama LLM    : checking at startup… (${env.OLLAMA_BASE_URL})`);
    log.info(`Persistence   : queue concurrency ${getPersistConcurrency()}`);

    // ── Termination Handling ──────────────────────────────────────────────────
    // W12: one authoritative shutdown. Every trigger joins the same promise, so
    // a second signal cannot call process.exit while the first is still draining.
    let lifecycle: ReturnType<typeof createLifecycle> | null = null;
    const getLifecycle = () => {
        if (lifecycle) return lifecycle;
        lifecycle = createLifecycle({
            timeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 15000),
            onStepStart: (name) => log.info(`[Shutdown] ${name}…`),
            steps: [
                { name: 'drain persistence queue', run: () => drainPersistenceQueue(), timeoutMs: 10000 },
                { name: 'cleanup domain queue', run: () => cleanupDomainQueue() },
                { name: 'flush dedup store', run: () => { logDedupSummary(); closeDedupStore(); } },
                { name: 'close database', run: () => closeDb(), timeoutMs: 5000 },
                {
                    name: 'restore terminal',
                    run: () => {
                        if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
                            process.stdin.setRawMode(false);
                        }
                    },
                },
                {
                    name: 'close loggers',
                    run: () => {
                        closeMetrics();
                        logStructured('info', 'Shutdown complete', { service: 'main', event: 'shutdown' });
                        closeJsonLogger();
                        closeFileLogger();
                    },
                },
            ],
        });
        return lifecycle;
    };

    const shutdown = (reason: Parameters<ReturnType<typeof createLifecycle>['shutdown']>[0]) => {
        log.info('\n[Main] 🛑 ' + reason + '. Shutting down gracefully...');
        const report = getLifecycle().shutdown(reason);
        report.then((r) => {
            if (r.failed.length) console.error('[Main] Shutdown step failures:', r.failed);
            if (r.timedOut.length) console.error('[Main] Shutdown steps abandoned after timeout:', r.timedOut);
        });
        return report;
    };

    process.on('SIGINT', () => {
        // A second Ctrl+C is an explicit "stop now", not another drain.
        if (getLifecycle().isShuttingDown()) process.exit(EXIT_CODES.SIGINT);
        void shutdown('SIGINT');
    });
    process.on('SIGTERM', () => {
        if (getLifecycle().isShuttingDown()) process.exit(EXIT_CODES.SIGTERM);
        void shutdown('SIGTERM');
    });

    // Optional: terminate with 'q' key if running in a TTY
    if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.setEncoding('utf-8');
        process.stdin.on('data', (key: string) => {
            if (key === 'q' || key === 'Q') {
                void shutdown('manual');
            }
            // Preserve Ctrl+C functionality in raw mode
            if (key === '\u0003') {
                void shutdown('SIGINT');
            }
        });
        log.info('[Main] Press "q" to stop the crawler gracefully.');
    }

    // W11: the deadline is a wall clock, not a request count. When it fires the
    // run drains what is in flight and exits 4, so "stopped early" is
    // distinguishable from "finished" and from "crashed".
    if (Number.isFinite(runDeadlineAt)) {
        const remaining = Math.max(0, runDeadlineAt - Date.now());
        const timer = setTimeout(() => {
            log.warning(`[Main] ⏱ Run deadline reached (${deadlineMs} ms). Draining and exiting.`);
            void shutdown('deadline');
        }, remaining);
        timer.unref();
    }

    // 0. Initialise subsystems
    initMetrics();
    initDomainQueue();
    initDedupStore();

    // 0b. Provider-aware LLM setup (model-select bridge + health check)
    await initLLM();

    // 1. Verify PostgreSQL connectivity
    log.info('[DB] Checking PostgreSQL connection to "crawl_job" database…');
    const dbAlive = await pingDb();
    if (dbAlive) {
        const total = await countJobsInDb();
        log.info(`[DB] ✓ Connected to "crawl_job". ${total >= 0 ? total + ' jobs in store.' : ''}`);
    } else {
        log.warning('[DB] ⚠ PostgreSQL unreachable — jobs will only be saved to local JSON.');
    }
    logStructured('info', 'Database connectivity', {
        service: 'db',
        status: dbAlive ? 'ok' : 'unreachable',
    });

    // ── PART 1: Run FREE API sources FIRST (no Playwright needed) ─────────────
    const queries = getSearchQueries();
    log.info(`\n${'─'.repeat(60)}`);
    log.info('  TIER 0 (PRE): Free API/RSS Sources — HimalayasRSS');
    log.info(`${'─'.repeat(60)}`);

    const apiResults = await Promise.allSettled([
        fetchHimalayasRss(queries[0]),
    ]);

    // Persist API results through dedup pipeline (skip DomainQueue as specified)
    for (const result of apiResults) {
        if (result.status === 'fulfilled' && result.value) {
            const sr = result.value;
            for (const job of sr.jobs) {
                const record: any = { ...job, scrapedAt: new Date().toISOString() };
                recordJobExtracted();
                const { isDuplicate } = await isDuplicateJob(record);
                if (!isDuplicate) {
                    try {
                        const persisted = (await persistWithRetry(record as StorableJob, { deadline: runDeadlineAt })).result;
                        if (isDurableOutcome(persisted)) {
                            await markJobAsStored(record);
                            recordJobStored();
                            apiJobsCount++;
                        } else {
                            recordJobPersistenceFailed();
                            recordFailure(record as StorableJob, persisted, ctx.runId);
                            log.error(`[API] ✗ ${persisted.outcome} persistence for "${record.title ?? 'unknown'}": ${persisted.reason ?? ''}`);
                        }
                    } catch (err: any) {
                        recordJobPersistenceFailed();
                        log.error(`[API] Persistence failed for "${record.title ?? 'unknown'}": ${err?.message ?? err}`);
                    }
                } else {
                    recordJobDeduplicated();
                }
            }
            log.info(`[API] ${sr.source}: ${sr.jobs.length} jobs fetched, ${sr.error ? 'ERROR: ' + sr.error : 'OK'}`);
        }
    }
    log.info(`[API] Total API jobs stored: ${apiJobsCount}`);

    // 2. Build proxy pool
    const validPool = await buildProxyPool();
    logStructured('info', 'Proxy pool ready', {
        service: 'proxy',
        poolSize: validPool.length,
    });
    await sendStartupAlert(validPool.length);

    log.info(`Search queries: ${queries.map(q => `"${q.keywords}"`).join(', ')}`);

    // 3. Run the tiered orchestrator (Google SERP, JSearch, RSS/HTTP sources)
    const runStart = Date.now();
    const orchestratorResult = await runOrchestrator(queries, hasPaidProxy);
    const orchestratorDuration = Date.now() - runStart;
    logStructured('info', 'Orchestrator completed', {
        service: 'orchestrator',
        headlessNeeded: orchestratorResult.headlessNeeded,
        durationMs: orchestratorDuration,
    });

    // 4. Run headless Playwright (Cutshort, Foundit, Shine, TimesJobs, Wellfound + optional Indeed/LinkedIn)
    const preCollectedApiJobs = apiJobsCount + orchestratorResult.jobsCollectedBeforeHeadless;
    const mainHeadlessDecision = decideHeadlessLaunch(preCollectedApiJobs, env.HEADLESS_SKIP_THRESHOLD);
    const shouldLaunchHeadless = orchestratorResult.headlessNeeded && mainHeadlessDecision.shouldLaunch;

    if (shouldLaunchHeadless) {
        if (mainHeadlessDecision.partialCollection) {
            log.warning(
                `[Main] Partial API collection (${mainHeadlessDecision.preCollectedJobs}/${mainHeadlessDecision.threshold}). ` +
                'Launching headless crawl.'
            );
        }
        log.info('\n' + '═'.repeat(60));
        log.info('  ACTIVATING TIER 2: HEADLESS BROWSER SCRAPING');
        log.info('  Cutshort + Foundit + Shine + TimesJobs + Wellfound via Playwright');
        log.info('═'.repeat(60));
        await runHeadlessCrawler(validPool, hasPaidProxy);
    } else {
        log.info(`[Main] ✓ Headless skipped: ${mainHeadlessDecision.reason}`);
    }

    // 7. Cleanup
    await drainPersistenceQueue();
    const persistStats = getPersistenceQueueStats();
    if (persistStats.active !== 0 || persistStats.queued !== 0) {
        log.warning(
            `[PersistenceQueue] Drain completed with non-zero stats: active=${persistStats.active}, queued=${persistStats.queued}`
        );
    }
    cleanupDomainQueue();
    logDedupSummary();
    closeDedupStore();

    // Final metrics + health snapshot
    logMetricsSummary();
    const finalReport = logHealthReport();

    // A run with unresolved durable-write failures is not a success, even when
    // the Dataset copy exists: the canonical store is the source of truth.
    const persistenceFailures = finalReport.snapshot.jobsPersistenceFailed;
    if (persistenceFailures > 0) {
        log.error(`[Main] ✗ ${persistenceFailures} job(s) failed durable persistence — exiting nonzero.`);
        process.exitCode = 1;
    }
    writeHealthReport(finalReport);
    closeMetrics();

    // Final rate-limit report
    log.info('=== Final Rate-Limit Report ===');
    await printCurrentStatus();
    printViolationHistory();
    await printRecommendations();
    await exportReport();

    // Completion alert
    const { jobsExtracted } = finalReport.snapshot;
    await sendCompletionAlert(jobsExtracted, Math.round((Date.now() - runStart) / 1000));

    // Release the writer lock, then the pool.
    await writerLock?.release();
    await closeDb();

    // Close file logger
    closeFileLogger();

    log.info('Crawler pipeline completed.');
}

if (isDirectExecution(import.meta.url)) {
    runCrawler().catch(async (err) => {
    console.error('[FATAL]', err);
    try {
        await drainPersistenceQueue();
        await closeDb();
    } catch {
        // no-op
    }
    closeJsonLogger();
    closeFileLogger();
    process.exit(1);
    });
}
