/**
 * src/routes.ts
 *
 * Central request router for the Crawlee PlaywrightCrawler.
 *
 * ROUTING STRATEGY
 * ─────────────────
 * Crawlee routes requests by the `label` field set at enqueue time.
 * We use domain-scoped label prefixes so every label unambiguously maps
 * to one extractor and one site:
 *
 *   BOARD_HUB        → generic hub (exampleBoard)
 *   JOB_DETAIL       → generic detail (exampleBoard)
 *   INDEED_HUB       → src/extractors/indeed.ts  (hub)
 *   INDEED_DETAIL    → src/extractors/indeed.ts  (detail)
 *   LINKEDIN_HUB     → src/extractors/linkedin.ts (hub)
 *   LINKEDIN_DETAIL  → src/extractors/linkedin.ts (detail)
 *
 * ADDING A NEW SITE
 * ──────────────────
 * 1. Create src/config/<site>.ts  — define selectors and URL helpers.
 * 2. Create src/extractors/<site>.ts — implement extractHub() and extractDetail().
 * 3. Import both here and add two router.addHandler() blocks below.
 * 4. In main.ts, call crawler.addRequests() with your seed URLs and the new labels.
 * That's it — no other files need to change.
 */

import { recordStageDuration } from './utils/metrics.js';
import { createPlaywrightRouter } from 'crawlee';
import { z } from 'zod';
import { Selectors } from './config.js';
import { isDuplicateJob, markJobAsStored } from './utils/dedup.js';
import { isDurableOutcome } from './utils/jobStore.js';
import { persistWithRetry } from './utils/resilientPersist.js';
import { recordFailure } from './utils/persistenceDeadLetter.js';
import type { StorableJob } from './utils/jobStore.js';
import { enqueuePersistenceTask } from './utils/persistenceQueue.js';
import {
    recordJobDeduplicated,
    recordJobExtracted,
    recordJobPersistenceFailed,
    recordJobStored,
} from './utils/metrics.js';

// ── Ollama LLM extraction
import {
    extractJobsFromHtml,
    filterFresherOnly,
    normalizeJobRecord,
    toStorableJob,
    isOllamaAvailable,
} from './services/ollamaExtractor.js';
import type { OllamaJobRecord } from './services/ollamaExtractor.js';

// ── Site-specific extractors (selector-based fallback)
import { extractExampleBoard } from './extractors/exampleBoard.js';
import { recordPageOutcome } from './utils/pageOutcomes.js';
import { completedDetail, failedDetail, readEvidence } from './extractors/outcome.js';
import type { DetailOutcome, HubOutcome } from './extractors/outcome.js';
import { extractIndeedHub, extractIndeedDetail } from './extractors/indeed.js';
import { extractLinkedInHub, extractLinkedInDetail } from './extractors/linkedin.js';
import { extractCutshortHub, extractCutshortDetail } from './extractors/cutshort.js';
import { extractFounditHub, extractFounditDetail } from './extractors/foundit.js';
import { extractShineHub, extractShineDetail } from './extractors/shine.js';
import { extractTimesJobsHub, extractTimesJobsDetail } from './extractors/timesjobs.js';
import { extractWellfoundHub, extractWellfoundDetail } from './extractors/wellfound.js';

export const router = createPlaywrightRouter();

// ─── Shared Zod Schema ────────────────────────────────────────────────────────

const JobSchema = z.object({
    url: z.string().url(),
    title: z.string().min(2),
    company: z.string().default('Unknown Company'),
    description: z.string().min(10),  // relaxed from 50: some API sources have short descriptions
    location: z.string().optional(),
    postedDate: z.string().optional(),
    jobType: z.string().optional(),
    salary: z.string().optional(),
    seniority: z.string().optional(),
    experience: z.string().optional(),
    source: z.string().optional(),
    platform: z.string().optional(),
    platformJobId: z.string().optional(),
    applyUrl: z.string().optional(),
    sourceTier: z.string().optional(),
    scrapedAt: z.string().datetime(),
});

export type JobRecord = z.infer<typeof JobSchema>;

// ─── Shared Save Helper ───────────────────────────────────────────────────────

async function saveJob(
    raw: Record<string, unknown>,
    pushData: (data: Record<string, unknown>) => Promise<void>,
    log: PlaywrightCrawlingContext_log
): Promise<void> {
    const withTimestamp = {
        ...raw,
        scrapedAt: new Date().toISOString(),
        sourceTier: raw.sourceTier ?? 'headless',
        platform: raw.platform ?? raw.source ?? 'unknown',
    };

    let clean: JobRecord;
    try {
        clean = JobSchema.parse(withTimestamp);
    } catch (err) {
        log.warning(`[Router] Validation failed: ${err}`);
        return;
    }
    recordJobExtracted();

    const { isDuplicate, reason } = await isDuplicateJob(clean);
    if (isDuplicate) {
        recordJobDeduplicated();
        log.debug(`[Router] DUPLICATE (${reason}): "${clean.title}" @ "${clean.company}"`);
        return;
    }

    const persisted = (await persistWithRetry(clean as unknown as StorableJob)).result;
    const durable = isDurableOutcome(persisted);
    if (durable) {
        recordJobStored();
        await markJobAsStored(clean);
    } else {
        recordJobPersistenceFailed();
        recordFailure(clean as unknown as StorableJob, persisted, process.env.CRAWL_RUN_ID ?? 'unknown');
        log.error(`[Router] ✗ ${persisted.outcome} persistence for "${clean.title}": ${persisted.reason ?? ''}`);
    }

    try {
        await pushData(clean);
    } catch (err) {
        log.error(`[Router] pushData() failed: ${err}`);
        return;
    }
    if (durable) log.info(`[Router] Stored [${clean.source ?? 'unknown'}]: "${clean.title}" @ "${clean.company}"`);
}

type PlaywrightCrawlingContext_log = import('crawlee').PlaywrightCrawlingContext['log'];

// ─── Outcome helpers (W20) ────────────────────────────────────────────────────
// A hub or detail handler always records what happened, so a blocked page is
// never counted as a page with zero jobs.

async function runHubExtractor(
    context: import('crawlee').PlaywrightCrawlingContext,
    extract: (context: import('crawlee').PlaywrightCrawlingContext) => Promise<HubOutcome>
): Promise<void> {
    const outcome = await extract(context);
    recordPageOutcome(outcome);

    if (outcome.kind === 'blocked' || outcome.kind === 'drift' || outcome.kind === 'navigation') {
        context.log.warning(`[Router] ${outcome.source} hub ${outcome.kind}: ${outcome.reason ?? ''}`);
    }
}

async function runDetailExtractor(
    context: import('crawlee').PlaywrightCrawlingContext,
    extract: (context: import('crawlee').PlaywrightCrawlingContext) => Promise<DetailOutcome>,
    label: string
): Promise<void> {
    const { page, request, pushData, log } = context;
    const outcome = await extract(context);

    if (outcome.kind === 'completed' && outcome.items.length > 0) {
        recordPageOutcome(outcome);
        for (const item of outcome.items) {
            await saveJob(item, pushData, log);
        }
        return;
    }

    // A layout change is the only case a model can still solve. A block, a closed
    // posting and a page error are not sent to the model.
    if (outcome.kind === 'drift' || outcome.kind === 'partial') {
        const recovered = await ollamaExtractAndSave(page, request, pushData, log, label);
        if (recovered) {
            recordPageOutcome({
                ...outcome,
                kind: 'completed',
                reason: 'recovered by model extraction after layout drift'
            });
            log.info(`[Router] ${label}: layout drift recovered by model extraction.`);
            return;
        }
    }

    recordPageOutcome(outcome);
    log.warning(`[Router] ${label} ${outcome.kind}: ${outcome.reason ?? ''}`);
}

// ─── Default Handler ──────────────────────────────────────────────────────────

router.addDefaultHandler(async ({ request, log }) => {
    log.warning(`[Router] No handler for label="${request.label}" url=${request.url}`);
});

// ─── Generic / ExampleBoard ───────────────────────────────────────────────────

router.addHandler('BOARD_HUB', async (context) => {
    await runHubExtractor(context, extractExampleBoard);
});

router.addHandler('JOB_DETAIL', async ({ page, request, log, pushData }) => {
    log.info(`[Router/JOB_DETAIL] Extracting: ${request.url}`);

    await page.waitForSelector(Selectors.exampleBoard.title, { timeout: 5000 }).catch(() => null);

    const title = await page.locator(Selectors.exampleBoard.title).first().innerText().catch(() => '');
    const company = await page.locator(Selectors.exampleBoard.company).first().innerText().catch(() => '');
    const description = await page.locator('.job-description').first().innerText().catch(() => '');
    const location = await page.locator('.job-location').first().innerText().catch(() => undefined);
    const postedDate = await page.locator('.job-posted-date').first().getAttribute('datetime').catch(() => undefined);
    const url = request.loadedUrl ?? request.url;
    const evidence = await readEvidence(page, url);

    if (!title || !description) {
        const outcome = failedDetail(
            'exampleboard',
            url,
            evidence,
            'drift',
            'title or description missing — layout changed'
        );
        recordPageOutcome(outcome);
        log.warning(`[Router/JOB_DETAIL] drift: ${outcome.reason}`);
        return;
    }

    recordPageOutcome(completedDetail('exampleboard', url, { title, company, description }, evidence));
    await saveJob(
        { url, title, company, description, location, postedDate, source: 'exampleboard' },
        pushData,
        log
    );
});

// ─── Indeed (disabled by default — ENABLE_INDEED=true to activate) ────────────

router.addHandler('INDEED_HUB', async (context) => {
    await runHubExtractor(context, extractIndeedHub);
});

router.addHandler('INDEED_DETAIL', async (context) => {
    await runDetailExtractor(context, extractIndeedDetail, 'INDEED_DETAIL');
});

// ─── LinkedIn (disabled by default — ENABLE_LINKEDIN=true to activate) ────────

router.addHandler('LINKEDIN_HUB', async (context) => {
    await runHubExtractor(context, extractLinkedInHub);
});

router.addHandler('LINKEDIN_DETAIL', async (context) => {
    await runDetailExtractor(context, extractLinkedInDetail, 'LINKEDIN_DETAIL');
});

// ─── Ollama-powered extraction helper ─────────────────────────────────────────
// Shared by all hub/detail handlers below. Wraps extractJobsFromHtml in
// try/catch so Ollama failure NEVER crashes the crawl.

async function ollamaExtractAndSave(
    page: import('crawlee').PlaywrightCrawlingContext['page'],
    request: import('crawlee').PlaywrightCrawlingContext['request'],
    pushData: (data: Record<string, unknown>) => Promise<void>,
    log: PlaywrightCrawlingContext_log,
    label: string
): Promise<boolean> {
    if (!isOllamaAvailable()) return false;

    const rawHtml = await page.innerHTML('body').catch(() => '');
    if (!rawHtml || rawHtml.length < 100) return false;

    const pageUrl = request.loadedUrl ?? request.url;
    const source = label;

    let jobs: OllamaJobRecord[] = [];
    const extractionStartedAt = process.hrtime.bigint();
    try {
        jobs = await extractJobsFromHtml(rawHtml, pageUrl, source);
        jobs = filterFresherOnly(jobs);
        log.info(`[OllamaExtractor] ${source} → extracted ${jobs.length} fresher jobs from ${pageUrl}`);
    } catch (err) {
        log.error(`[OllamaExtractor] Failed for ${source}: ${(err as Error).message}`);
        return false;  // fall back to selector-based
    } finally {
        // W44: real extraction time, recorded where the work happens, so a
        // budget can be checked against an actual crawl rather than a fixture.
        recordStageDuration('extract', Number(process.hrtime.bigint() - extractionStartedAt) / 1e6);
    }

    if (jobs.length === 0) return false;

    for (const job of jobs) {
        const normalized = normalizeJobRecord(job, source);
        const storable = toStorableJob(normalized, pageUrl);
        await saveJob(storable, pushData, log);
    }

    return true;  // successfully extracted via Ollama
}

// ─── Cutshort ─────────────────────────────────────────────────────────────────

router.addHandler('CUTSHORT_HUB', async (context) => {
    await runHubExtractor(context, extractCutshortHub);
});

router.addHandler('CUTSHORT_DETAIL', async (context) => {
    await runDetailExtractor(context, extractCutshortDetail, 'CUTSHORT_DETAIL');
});

// ─── Foundit.in (ex-Monster India) ────────────────────────────────────────────

router.addHandler('FOUNDIT_HUB', async (context) => {
    await runHubExtractor(context, extractFounditHub);
});

router.addHandler('FOUNDIT_DETAIL', async (context) => {
    await runDetailExtractor(context, extractFounditDetail, 'FOUNDIT_DETAIL');
});

// ─── Shine.com ────────────────────────────────────────────────────────────────

router.addHandler('SHINE_HUB', async (context) => {
    await runHubExtractor(context, extractShineHub);
});

router.addHandler('SHINE_DETAIL', async (context) => {
    await runDetailExtractor(context, extractShineDetail, 'SHINE_DETAIL');
});

// ─── TimesJobs ────────────────────────────────────────────────────────────────

router.addHandler('TIMESJOBS_HUB', async (context) => {
    await runHubExtractor(context, extractTimesJobsHub);
});

router.addHandler('TIMESJOBS_DETAIL', async (context) => {
    await runDetailExtractor(context, extractTimesJobsDetail, 'TIMESJOBS_DETAIL');
});

// ─── Wellfound (ex-AngelList) ─────────────────────────────────────────────────

router.addHandler('WELLFOUND_HUB', async (context) => {
    await runHubExtractor(context, extractWellfoundHub);
});

router.addHandler('WELLFOUND_DETAIL', async (context) => {
    await runDetailExtractor(context, extractWellfoundDetail, 'WELLFOUND_DETAIL');
});
