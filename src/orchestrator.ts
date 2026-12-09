/**
 * src/orchestrator.ts
 *
 * TIERED JOB SCRAPING ORCHESTRATOR
 *
 * Executes job data collection in a strict cascade:
 *
 *   TIER 1 (PRIMARY)    → Google Jobs SERP (HTTP + Cheerio)
 *   TIER 2 (SECONDARY)  → JSearch API (REST API)
 *   TIER 3 (TERTIARY)   → Indeed RSS, Internshala HTTP, Naukri HTTP
 *   TIER 4 (QUATERNARY) → Indeed + LinkedIn headless (Playwright)
 *                         Only activated when the API tiers could not deliver:
 *                           a) nothing was collected, or
 *                           b) a source failed, so coverage is known to be partial.
 *                         A successful but small collection is API-first: no browser.
 *
 * PROXY-AWARE STRATEGY
 * ─────────────────────
 * - With PAID proxies → Tier 4 headless runs aggressively (higher concurrency,
 *   browser fingerprinting, full resource blocking for speed).
 * - With FREE proxies → Tier 4 runs conservatively or is skipped entirely to
 *   avoid triggering Akamai/Datadome blocks that waste free proxy bandwidth.
 *
 * All tiers feed into the same dedup + Zod validation + DB pipeline.
 */

import { log, Dataset } from 'crawlee';
import { z } from 'zod';
import { isDuplicateJob, markJobAsStored } from './utils/dedup.js';
import { isDurableOutcome } from './utils/jobStore.js';
import { persistWithRetry } from './utils/resilientPersist.js';
import { recordFailure } from './utils/persistenceDeadLetter.js';
import type { StorableJob } from './utils/jobStore.js';
import { enqueuePersistenceTask } from './utils/persistenceQueue.js';
import { runJobsParallel } from './utils/jobBatchRunner.js';
import { decideHeadlessLaunch, resolveHeadlessSkipThreshold } from './utils/headlessDecision.js';
import {
    recordJobDeduplicated,
    recordJobExtracted, recordStageDuration,
    recordJobPersistenceFailed,
    recordJobStored,
} from './utils/metrics.js';

// ── Source imports
import { fetchSerperJobs } from './sources/serperApi.js';
import { fetchJobicyRss } from './sources/jobicyRss.js';
import { fetchIndeedRss } from './sources/indeedRss.js';
import { fetchInternshalaJobs } from './sources/internshalaHttp.js';
import { fetchNaukriJobs } from './sources/naukriHttp.js';

// ── Provider system imports (Phase 2: Core Logic)
import { loadProviders, fetchJobsForEntry, fetchEntryResult } from './providers/index.js';
import { providerJobToRawListing } from './domain/providerRecord.js';
import { loadPortalConfig, getFilteredCompanies } from './utils/portalConfig.js';
import { filterJobs } from './utils/filterPipeline.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { rankJobs, loadWeights } from './utils/ranking.js';
import type { Job as ProviderJob } from './providers/_types.js';

import type { RawJobListing, SearchQuery, SourceResult, SourceTier } from './sources/types.js';

// ─── Configuration ────────────────────────────────────────────────────────────

/** Minimum combined job count before we skip headless (Tier 2). */
const MIN_JOBS_BEFORE_HEADLESS = Number(process.env.MIN_JOBS_BEFORE_HEADLESS ?? 15);
// W23: one knob, one default. The old code took Math.max() of this and the
// caller's threshold, which silently overrode a lower operator setting.
const HEADLESS_SKIP_THRESHOLD = resolveHeadlessSkipThreshold(
    process.env.HEADLESS_SKIP_THRESHOLD,
    Number.isFinite(MIN_JOBS_BEFORE_HEADLESS) ? MIN_JOBS_BEFORE_HEADLESS : 15
);

// ─── Zod Schema (aligned with STRATEGY.md § 7) ───────────────────────────────

const JobSchema = z.object({
    url: z.string().url(),
    title: z.string().min(2),
    company: z.string().default('Unknown Company'),
    description: z.string().min(10),
    location: z.string().optional(),
    postedDate: z.string().optional(),
    jobType: z.string().optional(),
    salary: z.string().optional(),
    experience: z.string().optional(),
    seniority: z.string().optional(),
    source: z.string().optional(),
    platform: z.string().optional(),
    platformJobId: z.string().optional(),
    applyUrl: z.string().optional(),
    sourceTier: z.string().optional(),
    scrapedAt: z.string().datetime(),
});

type JobRecord = z.infer<typeof JobSchema>;

// ─── Job Save Pipeline ────────────────────────────────────────────────────────

async function saveJobFromSource(raw: RawJobListing, dataset: Dataset): Promise<boolean> {
    const withTimestamp = {
        ...raw,
        scrapedAt: new Date().toISOString(),
        platform: raw.source,
        sourceTier: raw.sourceTier ?? 'direct_crawl',
    };

    let clean: JobRecord;
    try {
        clean = JobSchema.parse(withTimestamp);
    } catch (err) {
        log.debug(`[Orchestrator] Validation failed for "${raw.title}": ${err}`);
        return false;
    }
    recordJobExtracted();

    const dedupStartedAt = process.hrtime.bigint();
    const { isDuplicate, reason } = await isDuplicateJob(clean);
    recordStageDuration('dedup', Number(process.hrtime.bigint() - dedupStartedAt) / 1e6);
    if (isDuplicate) {
        recordJobDeduplicated();
        log.debug(`[Orchestrator] DUPLICATE (${reason}): "${clean.title}" @ "${clean.company}"`);
        return false;
    }

    // Acknowledge only after the durable write commits; the Dataset copy is a
    // recovery path, not evidence that the row was stored in PostgreSQL.
    const persistStartedAt = process.hrtime.bigint();
    const persisted = (await persistWithRetry(clean as unknown as StorableJob)).result;
    recordStageDuration('persist', Number(process.hrtime.bigint() - persistStartedAt) / 1e6);
    const durable = isDurableOutcome(persisted);
    if (durable) {
        recordJobStored();
        await markJobAsStored(clean);
    } else {
        recordJobPersistenceFailed();
        log.error(`[Orchestrator] ✗ ${persisted.outcome} persistence for "${clean.title}" @ "${clean.company}": ${persisted.reason ?? ''}`);
    }

    try {
        await dataset.pushData(clean);
    } catch (err) {
        log.error(`[Orchestrator] pushData failed: ${err}`);
        return false;
    }
    if (durable) log.info(`[Orchestrator] ✓ Stored [${clean.source}]: "${clean.title}" @ "${clean.company}"`);
    return durable;
}

// ─── Tier Execution Helpers ───────────────────────────────────────────────────

async function runTier(
    tierName: string,
    tier: SourceTier,
    fetchers: Array<() => Promise<SourceResult>>
): Promise<{ results: SourceResult[]; totalJobs: number }> {
    log.info(`\n${'═'.repeat(60)}`);
    log.info(`  TIER: ${tierName} (${tier})`);
    log.info(`${'═'.repeat(60)}`);

    const results: SourceResult[] = [];

    const promises = fetchers.map(fn => fn().catch((err: any): SourceResult => ({
        source: 'unknown',
        tier,
        jobs: [],
        durationMs: 0,
        error: err.message,
    })));

    const settled = await Promise.allSettled(promises);

    for (const result of settled) {
        if (result.status === 'fulfilled') {
            results.push(result.value);
        }
    }

    const totalJobs = results.reduce((sum, r) => sum + r.jobs.length, 0);

    for (const r of results) {
        const status = r.error ? `✗ ERROR: ${r.error}` : `✓ ${r.jobs.length} jobs`;
        log.info(`  [${r.source}] ${status} (${r.durationMs}ms)`);
    }
    log.info(`  → Tier total: ${totalJobs} raw jobs`);

    return { results, totalJobs };
}

async function processTierResultsParallel(
    results: SourceResult[],
    dataset: Dataset
): Promise<{ stored: number; duplicates: number }> {
    // Ordering between jobs is not required for correctness: dedup + persistence are idempotent.
    const jobs = results.flatMap((result) => result.jobs);
    const run = await runJobsParallel(jobs, (job) => saveJobFromSource(job, dataset));
    return {
        stored: run.stored,
        duplicates: run.skipped,
    };
}

// ─── Main Orchestrator ────────────────────────────────────────────────────────

export interface OrchestratorResult {
    totalStored: number;
    totalDuplicatesSkipped: number;
    totalValidationFailed: number;
    tierBreakdown: Record<string, { raw: number; stored: number }>;
    headlessNeeded: boolean;
    jobsCollectedBeforeHeadless: number;
    headlessSkipThreshold: number;
    durationMs: number;
}

/**
 * Runs the full tiered job collection pipeline.
 *
 * @param queries      Array of search queries to run across all sources
 * @param hasPaidProxy Whether the active proxy pool is a paid/residential service
 * @returns            Summary report of what was collected
 */
export async function runOrchestrator(
    queries: SearchQuery[],
    hasPaidProxy: boolean = false
): Promise<OrchestratorResult> {
    const orchestratorStart = Date.now();
    const dataset = await Dataset.open();

    let totalStored = 0;
    let totalDuplicatesSkipped = 0;
    let totalValidationFailed = 0;
    const tierBreakdown: Record<string, { raw: number; stored: number }> = {};

    log.info('\n' + '█'.repeat(60));
    log.info('  JOB SCRAPING ORCHESTRATOR — TIERED EXECUTION');
    log.info('  Queries: ' + queries.map(q => `"${q.keywords}"`).join(', '));
    log.info('  Proxy:   ' + (hasPaidProxy ? 'PAID ✓ (Headless enabled)' : 'FREE/UNKNOWN (Headless conditional)'));
    log.info('█'.repeat(60));

    // ── TIER 1: Serper API (PRIMARY — always runs) ──────────────────────
    const tier1Fetchers = queries.map(q => () => fetchSerperJobs(q));
    const tier1 = await runTier('Serper.dev API', 'TIER_0', tier1Fetchers);

    const tier1Persist = await processTierResultsParallel(tier1.results, dataset);
    const tier1stored = tier1Persist.stored;
    totalStored += tier1Persist.stored;
    totalDuplicatesSkipped += tier1Persist.duplicates;
    tierBreakdown['serper_api'] = { raw: tier1.totalJobs, stored: tier1stored };

    // ── TIER 2: Jobicy RSS (SECONDARY — always runs as supplement) ────────────
    const tier2Fetchers = queries.map(q => () => fetchJobicyRss(q));
    const tier2 = await runTier('Jobicy RSS', 'TIER_0', tier2Fetchers);

    const tier2Persist = await processTierResultsParallel(tier2.results, dataset);
    const tier2stored = tier2Persist.stored;
    totalStored += tier2Persist.stored;
    totalDuplicatesSkipped += tier2Persist.duplicates;
    tierBreakdown['jobicy_rss'] = { raw: tier2.totalJobs, stored: tier2stored };

    // ── TIER 3: RSS + HTTP sources (TERTIARY — run in parallel) ───────────────
    const tier3Fetchers: Array<() => Promise<SourceResult>> = [];
    for (const q of queries) {
        tier3Fetchers.push(
            () => fetchIndeedRss(q),
            () => fetchInternshalaJobs(q),
            () => fetchNaukriJobs(q),
        );
    }
    const tier3 = await runTier('RSS & HTTP Sources', 'TIER_1', tier3Fetchers);

    const tier3Persist = await processTierResultsParallel(tier3.results, dataset);
    const tier3stored = tier3Persist.stored;
    totalStored += tier3Persist.stored;
    totalDuplicatesSkipped += tier3Persist.duplicates;
    tierBreakdown['indeed_rss'] = {
        raw: tier3.results.filter(r => r.source === 'indeed_rss').reduce((s, r) => s + r.jobs.length, 0),
        stored: 0,
    };
    tierBreakdown['internshala'] = {
        raw: tier3.results.filter(r => r.source === 'internshala').reduce((s, r) => s + r.jobs.length, 0),
        stored: 0,
    };
    tierBreakdown['naukri'] = {
        raw: tier3.results.filter(r => r.source === 'naukri').reduce((s, r) => s + r.jobs.length, 0),
        stored: 0,
    };

    // ── TIER 4: ATS Provider System (Phase 2) ────────────────────────────────
    // Uses the dynamic provider plugin system to fetch from configured ATS platforms
    // (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Recruitee, IBM)
    // and remote job feeds (RemoteOK, Remotive, WorkingNomads).
    //
    // This tier runs in parallel with the headless tier — it uses lightweight HTTP
    // (no Playwright) so it's safe to run regardless of proxy quality.
    log.info(`\n${'═'.repeat(60)}`);
    log.info('  TIER 4: ATS PROVIDER SYSTEM (Plugin-based HTTP)');
    log.info(`${'═'.repeat(60)}`);

    let providerJobs: ProviderJob[] = [];
    let providerFailures = 0;
    try {
        // Load portal config to discover which companies to scan
        const portalConfig = loadPortalConfig();
        const companies = getFilteredCompanies();

        // Load all available providers
        const providers = await loadProviders();
        log.info(`[Providers] ${providers.length} provider(s) available: ${providers.map(p => p.id).join(', ')}`);

        if (companies.length > 0) {
            log.info(`[Providers] Scanning ${companies.length} configured company/ies...`);

            // Fetch jobs from each company through its resolved provider
            const companyPromises = companies.map(async (entry) => {
                const outcome = await fetchEntryResult(entry);
                if (outcome.resolution.outcome !== 'resolved') {
                    log.warning(
                        `[Providers] "${entry.name}": ${outcome.resolution.outcome} — ${outcome.resolution.reason}`
                    );
                    return [];
                }

                const jobs = outcome.jobs;

                // Apply filter pipeline from portal config
                const filtered = filterJobs(jobs, portalConfig);
                const filteredCount = jobs.length - filtered.length;
                if (filteredCount > 0) {
                    log.debug(`[Providers] "${entry.name}": ${filteredCount} job(s) filtered out by portal config`);
                }

                return filtered;
            });

            const results = await Promise.allSettled(companyPromises);
            for (const result of results) {
                if (result.status === 'fulfilled') {
                    providerJobs.push(...result.value);
                } else {
                    providerFailures++;
                }
            }
        } else {
            log.info('[Providers] No companies configured in config/portals.yml — run feed providers only');

            // Run feed providers even without company config
            const feedProviderIds = ['remoteok', 'remotive', 'workingnomads'];
            for (const feedProv of providers) {
                if (feedProviderIds.includes(feedProv.id)) {
                    try {
                        const jobs = await fetchJobsForEntry(
                            { name: feedProv.id, provider: feedProv.id },
                            feedProv
                        );
                        providerJobs.push(...jobs);
                    } catch (err: any) {
                        providerFailures++;
                        log.warning(`[Providers] Feed provider "${feedProv.id}" failed: ${err.message}`);
                    }
                }
            }
        }
    } catch (err: any) {
        log.warning(`[Providers] Provider tier error: ${err.message}`);
    }

    // Convert provider jobs to SourceResult for the standard pipeline
    let providerStored = 0;
    if (providerJobs.length > 0) {
        log.info(`[Providers] Total jobs from provider system: ${providerJobs.length}`);

        // W22: order by an explainable score so the most plausible vacancies are
        // the ones an operator sees first, and record the breakdown for audit.
        const rankingConfig = loadPortalConfig();
        const ranked = rankJobs(providerJobs, {
            titles: rankingConfig.search_queries.map((q) => q.keywords),
            locations: rankingConfig.search_queries.map((q) => q.location ?? '').filter(Boolean),
        }, loadWeights());
        providerJobs = ranked.map((entry) => entry.job);
        try {
            mkdirSync('storage', { recursive: true });
            writeFileSync(
                'storage/last-ranking.json',
                JSON.stringify(ranked.slice(0, 25).map((entry) => ({
                    url: entry.job.url,
                    title: entry.job.title,
                    score: entry.score,
                    components: entry.components,
                })), null, 2) + '\n',
                'utf8'
            );
        } catch (err: any) {
            log.debug(`[Ranking] Could not write ranking artifact: ${err?.message ?? err}`);
        }
        for (const entry of ranked.slice(0, 3)) {
            log.info(
                `[Ranking] ${entry.score.toFixed(3)} ${entry.job.title} — ` +
                `title ${entry.components.title.toFixed(2)}, location ${entry.components.location.toFixed(2)}, ` +
                `fresh ${entry.components.freshness.toFixed(2)}, salary ${entry.components.salary.toFixed(2)}, ` +
                `complete ${entry.components.completeness.toFixed(2)}`
            );
        }

        // Dedup + persist through standard pipeline
        for (const job of providerJobs) {
            recordJobExtracted();
            const record: RawJobListing = providerJobToRawListing(job);

            // Use saveJobFromSource for dedup + persistence
            const saved = await saveJobFromSource(record, dataset);
            if (saved) {
                totalStored++;
                providerStored++;
            } else {
                totalDuplicatesSkipped++;
            }
        }
    } else {
        log.info('[Providers] No jobs fetched from provider system.');
    }
    tierBreakdown['provider_system'] = { raw: providerJobs.length, stored: providerStored };

    // ── TIER 5 DECISION: Do we need headless? ─────────────────────────────────
    const combinedBeforeHeadless = totalStored;
    const effectiveSkipThreshold = HEADLESS_SKIP_THRESHOLD;
    const launchDecision = decideHeadlessLaunch({
        collected: combinedBeforeHeadless,
        threshold: effectiveSkipThreshold,
        sourcesFailed: providerFailures,
        force: process.env.HEADLESS_ALWAYS === '1',
    });
    const headlessNeeded = launchDecision.shouldLaunch;
    if (launchDecision.partialCollection) {
        log.warning(
            `[Orchestrator] Partial API collection (${launchDecision.preCollectedJobs}/${launchDecision.threshold}). ` +
            'Launching headless fallback.'
        );
    }

    log.info(`\n${'─'.repeat(60)}`);
    log.info(`  HEADLESS DECISION`);
    log.info(`  Jobs stored so far : ${combinedBeforeHeadless}`);
    log.info(`  Skip threshold     : ${effectiveSkipThreshold}`);
    log.info(`  Paid proxy         : ${hasPaidProxy ? 'YES' : 'NO'}`);
    log.info(`  Decision reason    : ${launchDecision.reason}`);
    log.info(`  Headless needed    : ${headlessNeeded ? 'YES — activating Tier 4' : 'NO — skip Tier 4'}`);
    log.info(`${'─'.repeat(60)}`);

    // ── Final Summary ─────────────────────────────────────────────────────────
    const durationMs = Date.now() - orchestratorStart;

    log.info(`\n${'█'.repeat(60)}`);
    log.info(`  ORCHESTRATOR COMPLETE`);
    log.info(`  Total stored:     ${totalStored}`);
    log.info(`  Duplicates:       ${totalDuplicatesSkipped}`);
    log.info(`  Duration:         ${(durationMs / 1000).toFixed(1)}s`);
    log.info(`  Headless needed:  ${headlessNeeded}`);
    log.info(`${'█'.repeat(60)}\n`);

    return {
        totalStored,
        totalDuplicatesSkipped,
        totalValidationFailed,
        tierBreakdown,
        headlessNeeded,
        jobsCollectedBeforeHeadless: combinedBeforeHeadless,
        headlessSkipThreshold: effectiveSkipThreshold,
        durationMs,
    };
}
