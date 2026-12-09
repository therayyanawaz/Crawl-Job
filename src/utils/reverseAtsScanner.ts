/**
 * src/utils/reverseAtsScanner.ts
 *
 * Reverse ATS discovery scanner — walks public company directories per ATS
 * (Greenhouse, Lever, Ashby, Workday) and surfaces fresh postings that match
 * configurable filters — no manual company curation needed.
 *
 * Ported from career-ops/scan-ats-full.mjs.
 *
 * Company directories come from the public job-board-aggregator dataset
 * (github.com/Feashliaa/job-board-aggregator), cached in data/cache/ for 24h.
 *
 * Zero LLM tokens — pure HTTP + JSON, uses the same provider modules as the
 * main crawler. Postings without a usable publish date are skipped.
 *
 * Commands:
 *   tracker scan-ats [--since N] [--ats greenhouse,lever] [--limit N]
 *                    [--dry-run] [--verbose]
 *
 * Exports (for programmatic use):
 *   reverseAtsScan(opts) — run the scan and return results
 *   entryOnHost(name, careersUrl, isCanonicalHost) — SSRF guard
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { appendHistoryRows, commitScan, insertPipelineLines, newOffersForPipeline, pipelineLine } from './scanCommit.js';
import { resolve, join, dirname } from 'node:path';
import { fetchJson, makeHttpCtx } from '../providers/_http.js';
import type { Provider, ProviderEntry, Job } from '../providers/_types.js';
import { runFilterPipeline, type FilterResult } from './filterPipeline.js';
import { loadPortalConfig, type PortalConfig } from './portalConfig.js';
import { loadCandidatePolicy, salaryTargetVerdict, roleRelevance } from './candidatePolicy.js';
import type { CandidatePolicy, RoleRelevance } from './candidatePolicy.js';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const PORTALS_PATH = resolve(PROJECT_ROOT, 'config', 'portals.yml');
const PIPELINE_PATH = resolve(PROJECT_ROOT, 'data', 'pipeline.md');
const CACHE_DIR = resolve(PROJECT_ROOT, 'data', 'cache', 'ats-companies');
const SCAN_HISTORY_PATH = resolve(PROJECT_ROOT, 'data', 'scan-history.tsv');
const CACHE_TTL_HOURS = 24;
const CONCURRENCY = 20;

// The dataset's value is freshness (new boards appear weekly), so pinning a
// commit would defeat the purpose. Integrity rests on two layers instead:
// SLUG_RE validates every entry before URL interpolation, and entryOnHost
// confirms the constructed URL resolves to the expected ATS host.
const DATASET_BASE = 'https://raw.githubusercontent.com/Feashliaa/job-board-aggregator/main/data';

// Dataset entries are external input destined for URL interpolation — reject
// anything outside a conservative slug charset.
const SLUG_RE = /^[A-Za-z0-9._-]+$/;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ScanAtsOptions {
    sinceDays?: number;
    limit?: number;
    ats?: string[];
    dryRun?: boolean;
    verbose?: boolean;
}

export interface ScanAtsResult {
    date: string;
    totalCompanies: number;
    totalErrors: number;
    newMatches: number;
    offers: JobOffer[];
    sources: string[];
    /** Why postings were not offered, counted instead of silently dropped. */
    skipped: {
        unknownDate: number;
        ineligible: number;
        duplicate: number;
    };
    /** First reason per rejection, so a misconfigured filter is visible. */
    rejectionReasons: string[];
    /** Where the candidate policy came from, and what it warned about. */
    candidatePolicy: { source: 'profile' | 'none'; warnings: string[] };
    /** What the commit actually wrote (null for a dry run). */
    saved: { added: number; duplicates: number } | null;
}

export interface JobOffer extends Job {
    source: string;
}

interface AtsSource {
    provider: Provider;
    dataset: string;
    toEntry: (slug: string) => ProviderEntry | null;
}

// ─── SSRF guard / defense in depth ───────────────────────────────────────────

/**
 * Confirms a constructed careers_url actually resolves to the expected ATS host
 * before it reaches provider.fetch(). Returns the synthetic entry, or null if
 * the URL won't parse or the host isn't canonical.
 */
export function entryOnHost(
    name: string,
    careersUrl: string,
    isCanonicalHost: (hostname: string) => boolean,
): { name: string; careers_url: string } | null {
    let hostname: string;
    try {
        ({ hostname } = new URL(careersUrl));
    } catch {
        return null;
    }
    return isCanonicalHost(hostname) ? { name, careers_url: careersUrl } : null;
}

// ─── Source definitions ───────────────────────────────────────────────────────

// Lazy-loaded provider references (loaded via async import to work in ESM context)
let _sourcesInitialized = false;

async function initSources(): Promise<void> {
    if (_sourcesInitialized) return;
    _sourcesInitialized = true;

    const providers: Array<{ key: string; module: string; fallback: Provider }> = [
        { key: 'greenhouse', module: 'greenhouse', fallback: { id: 'greenhouse', fetch: async () => { console.error('greenhouse provider not available'); return []; } } },
        { key: 'lever', module: 'lever', fallback: { id: 'lever', fetch: async () => { console.error('lever provider not available'); return []; } } },
        { key: 'ashby', module: 'ashby', fallback: { id: 'ashby', fetch: async () => { console.error('ashby provider not available'); return []; } } },
        { key: 'workday', module: 'workday', fallback: { id: 'workday', fetch: async () => { console.error('workday provider not available'); return []; } } },
    ];

    for (const p of providers) {
        try {
            const mod = await import(`../providers/${p.module}.js`);
            if (mod.default && typeof mod.default.fetch === 'function') {
                SOURCES[p.key].provider = mod.default;
            } else {
                console.warn(`⚠️  Provider "${p.key}" has no valid default export, using fallback`);
                SOURCES[p.key].provider = p.fallback;
            }
        } catch (err: any) {
            console.error(`⚠️  Failed to load provider "${p.key}": ${err.message}`);
            SOURCES[p.key].provider = p.fallback;
        }
    }
}

const SOURCES: Record<string, AtsSource> = {
    greenhouse: {
        provider: null as unknown as Provider,
        dataset: `${DATASET_BASE}/greenhouse_companies.json`,
        toEntry: (slug: string) => {
            if (!SLUG_RE.test(String(slug))) return null;
            return entryOnHost(
                String(slug),
                `https://job-boards.greenhouse.io/${slug}`,
                h => h === 'job-boards.greenhouse.io',
            );
        },
    },
    lever: {
        provider: null as unknown as Provider,
        dataset: `${DATASET_BASE}/lever_companies.json`,
        toEntry: (slug: string) => {
            if (!SLUG_RE.test(String(slug))) return null;
            return entryOnHost(
                String(slug),
                `https://jobs.lever.co/${slug}`,
                h => h === 'jobs.lever.co',
            );
        },
    },
    ashby: {
        provider: null as unknown as Provider,
        dataset: `${DATASET_BASE}/ashby_companies.json`,
        toEntry: (slug: string) => {
            if (!SLUG_RE.test(String(slug))) return null;
            return entryOnHost(
                String(slug),
                `https://jobs.ashbyhq.com/${slug}`,
                h => h === 'jobs.ashbyhq.com',
            );
        },
    },
    workday: {
        provider: null as unknown as Provider,
        dataset: `${DATASET_BASE}/workday_companies.json`,
        toEntry: (line: string) => {
            const [tenant, instance, site] = String(line).split('|');
            if (![tenant, instance, site].every(p => p && SLUG_RE.test(p))) return null;
            return entryOnHost(
                tenant,
                `https://${tenant}.${instance}.myworkdayjobs.com/${site}`,
                h => h === `${tenant}.${instance}.myworkdayjobs.com`,
            );
        },
    },
};

// ─── Eligibility ──────────────────────────────────────────────────────────────

/**
 * W21: the reverse scan uses the same rules as every other source tier. The old
 * local filters used substring matching and let "Remote" pass before any block
 * rule, so a Remote-US-only posting was offered to a candidate in India.
 */
export function offerEligibility(job: Job, config: PortalConfig): FilterResult {
    return runFilterPipeline(job, config);
}

function emptyPortalConfig(): PortalConfig {
    return {
        scan_history: { recheck_after_days: 7 },
        tracked_companies: [],
        search_queries: [],
        filters: { title_filter: { positive: [], negative: [] } },
    };
}

// ─── Seen URLs tracking (intra-scan dedup + cross-scan persistence) ──────────

interface SeenUrlsResult {
    seen: Set<string>;
    append: (url: string) => void;
    save: () => void;
}

function loadSeenUrls(): SeenUrlsResult {
    const pathCache = resolve(PROJECT_ROOT, 'data', 'cache', 'seen-urls.json');
    const dir = dirname(pathCache);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    let urls: string[] = [];
    if (existsSync(pathCache)) {
        try {
            urls = JSON.parse(readFileSync(pathCache, 'utf-8'));
        } catch { /* ignore */ }
    }

    const seen = new Set(urls);
    const pending: string[] = [];

    return {
        seen,
        append: (url: string) => { pending.push(url); seen.add(url); },
        save: () => {
            if (pending.length === 0) return;
            const updated = [...urls, ...pending];
            // Keep only last 50k URLs to bound file size
            const trimmed = updated.length > 50000 ? updated.slice(-50000) : updated;
            writeFileSync(pathCache, JSON.stringify(trimmed), 'utf-8');
        },
    };
}

// ─── Company list cache (24h TTL) ────────────────────────────────────────────

async function loadCompanyList(name: string, url: string): Promise<unknown[]> {
    mkdirSync(CACHE_DIR, { recursive: true });
    const cacheFile = join(CACHE_DIR, `${name}.json`);
    if (existsSync(cacheFile)) {
        const ageHours = (Date.now() - statSync(cacheFile).mtimeMs) / 3_600_000;
        if (ageHours < CACHE_TTL_HOURS) {
            try { return JSON.parse(readFileSync(cacheFile, 'utf-8')); } catch { /* refetch below */ }
        }
    }
    try {
        const data = await fetchJson(url, { timeoutMs: 30_000 });
        if (Array.isArray(data)) {
            writeFileSync(cacheFile, JSON.stringify(data), 'utf-8');
            return data;
        }
    } catch (err: any) {
        console.error(`⚠️  ${name}: could not download company list — ${err.message}`);
    }
    // Stale cache beats nothing
    if (existsSync(cacheFile)) {
        try { return JSON.parse(readFileSync(cacheFile, 'utf-8')); } catch { /* fall through */ }
    }
    return [];
}

// ─── Parallel fetch with concurrency limit ───────────────────────────────────

async function parallelEach<T>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<void>,
): Promise<void> {
    let i = 0;
    async function worker(): Promise<void> {
        while (i < items.length) {
            const item = items[i++];
            await fn(item);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

// ─── Pipeline append ─────────────────────────────────────────────────────────

/**
 * W35: one idempotent commit for a scan. Offers already present in
 * pipeline.md are dropped, history rows are keyed by (date, url), and the
 * seen-URL cache is saved before the files are written — so a re-run after an
 * interruption cannot duplicate what this run already recorded.
 */
function commitScanResults(
    offers: JobOffer[],
    date: string,
    seenCache: { save: () => void },
): { added: number; duplicates: number } {
    const existingPipeline = existsSync(PIPELINE_PATH) ? readFileSync(PIPELINE_PATH, 'utf-8') : '';
    // The run's own additions are already in its `seen` set, so the set is
    // intentionally empty here; the cache is consulted for URLs recorded by
    // earlier runs, which the pipeline check covers as well.
    const { fresh, duplicates } = newOffersForPipeline(offers, existingPipeline, new Set<string>());
    if (fresh.length === 0) return { added: 0, duplicates };

    const pipelineContent = insertPipelineLines(existingPipeline, fresh.map(pipelineLine));
    const existingHistory = existsSync(SCAN_HISTORY_PATH) ? readFileSync(SCAN_HISTORY_PATH, 'utf-8') : '';
    const historyContent = appendHistoryRows(existingHistory, fresh, date);

    // The cache goes first: if the process dies while writing the trackers, the
    // next run will still see these URLs and skip them.
    seenCache.save();
    commitScan([
        { file: PIPELINE_PATH, content: pipelineContent },
        { file: SCAN_HISTORY_PATH, content: historyContent },
    ]);
    return { added: fresh.length, duplicates };
}

// ─── Main scan ────────────────────────────────────────────────────────────────

export async function reverseAtsScan(opts: ScanAtsOptions = {}): Promise<ScanAtsResult> {
    const sinceDays = opts.sinceDays ?? 3;
    const limit = opts.limit ?? Infinity;
    const candidateAts = opts.ats ?? Object.keys(SOURCES);
    const verbose = opts.verbose ?? false;
    const cutoff = Date.now() - sinceDays * 86_400_000;

    await initSources();

    const unknown = candidateAts.filter(a => !SOURCES[a]);
    if (unknown.length > 0) {
        throw new Error(
            `Unknown ATS source(s): ${unknown.join(', ')}. Valid: ${Object.keys(SOURCES).join(', ')}`,
        );
    }

    const date = new Date().toISOString().slice(0, 10);

    // Load the same validated configuration every other tier reads.
    let portalConfig: PortalConfig;
    if (existsSync(PORTALS_PATH)) {
        try {
            portalConfig = loadPortalConfig();
        } catch (err: any) {
            console.warn(`⚠️  Could not load portals.yml: ${err.message}`);
            portalConfig = emptyPortalConfig();
        }
    } else {
        portalConfig = emptyPortalConfig();
    }

    if (!portalConfig.filters.title_filter?.positive?.length) {
        console.warn(
            '⚠️  No title_filter.positive configured — every fresh posting on every board will match. Consider adding keywords.',
        );
    }

    // The candidate's own salary/role policy comes from validated config only.
    const policy: CandidatePolicy = loadCandidatePolicy();
    if (policy.source === 'none') {
        for (const warning of policy.warnings) console.warn(`ℹ  ${warning}`);
    }

    const seenCache = loadSeenUrls();
    const { seen, append: markSeen } = seenCache;
    const ctx = makeHttpCtx();
    const offers: JobOffer[] = [];
    const roleCounts: Record<RoleRelevance, number> = { priority: 0, not_priority: 0, unknown: 0 };
    const skipped = { unknownDate: 0, ineligible: 0, duplicate: 0 };
    const rejectionReasons = new Set<string>();
    let totalCompanies = 0;
    let totalErrors = 0;

    for (const name of candidateAts) {
        const source = SOURCES[name];
        const list = await loadCompanyList(name, source.dataset);
        const entries = (list as string[])
            .slice(0, isFinite(limit) ? limit : undefined)
            .map(source.toEntry)
            .filter(Boolean) as ProviderEntry[];

        totalCompanies += entries.length;
        console.log(`\n⚙  ${name} — ${entries.length} companies`);

        let done = 0;
        let errors = 0;

        await parallelEach(entries, CONCURRENCY, async (entry) => {
            try {
                const jobs = await source.provider.fetch(entry, ctx);
                for (const job of jobs) {
                    if (!job.url || !job.title) continue;

                    // Unknown posting date: counted, not silently treated as fresh.
                    if (!job.postedAt) {
                        skipped.unknownDate++;
                        continue;
                    }
                    if (job.postedAt < cutoff) continue;

                    const verdict = offerEligibility(job, portalConfig);
                    if (!verdict.passed) {
                        skipped.ineligible++;
                        if (verdict.reason && rejectionReasons.size < 20) rejectionReasons.add(verdict.reason);
                        continue;
                    }

                    const salary = salaryTargetVerdict(job, policy);
                    if (!salary.passed) {
                        skipped.ineligible++;
                        if (salary.reason && rejectionReasons.size < 20) rejectionReasons.add(salary.reason);
                        continue;
                    }

                    if (seen.has(job.url)) {
                        skipped.duplicate++;
                        continue;
                    }

                    roleCounts[roleRelevance(job, policy)]++;
                    markSeen(job.url);
                    offers.push({ ...job, source: `${name}-full` });
                }
            } catch (err: any) {
                errors++;
                if (verbose) console.error(`  ✗ ${name}/${(entry as any).name}: ${err.message}`);
            }
            done++;
            if (done % 200 === 0 || done === entries.length) {
                process.stdout.write(`  ${done}/${entries.length} scanned, ${offers.length} total matches\r`);
            }
        });

        totalErrors += errors;
        console.log(`\n  done (${errors} unreachable boards skipped)`);
    }

    // W35: the artifacts are committed as one idempotent step, and the outcome
    // travels with the result so the CLI never claims a save that did not happen.
    let saved: { added: number; duplicates: number } | null = null;
    if (!opts.dryRun) {
        // Every matching URL this run added is marked seen; save them first so a
        // crash during the tracker writes cannot cause a duplicate next time.
        saved = commitScanResults(offers, date, seenCache);
    }

    return {
        saved,
        date,
        totalCompanies,
        totalErrors,
        newMatches: offers.length,
        offers,
        sources: candidateAts,
        skipped,
        rejectionReasons: [...rejectionReasons],
        candidatePolicy: { source: policy.source, warnings: policy.warnings },
    };
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

export async function scanAts(args: string[] = []): Promise<void> {
    if (args.includes('--help') || args.includes('-h')) {
        console.log(`\n╔══════════════════════════════════════════════════════════╗
║      Crawl-Job — Reverse ATS Scanner                 ║
╚══════════════════════════════════════════════════════════╝

  Walks public company directories per ATS (Greenhouse, Lever, Ashby,
  Workday) and surfaces fresh postings matching your portals.yml filters.

  USAGE
    tracker scan-ats [options]

  OPTIONS
    --since N            Look for postings from the last N days (default: 3)
    --ats X,Y,Z          Subset of ATS sources (default: all)
    --limit N            Max companies per ATS (default: unlimited)
    --dry-run            Preview without writing to pipeline.md
    --verbose            Log per-board fetch failures
    --help               Show this help

  EXAMPLES
    tracker scan-ats                           # Scan all ATS, last 3 days
    tracker scan-ats --since 7                 # Last 7 days
    tracker scan-ats --ats greenhouse,workday  # Subset of sources
    tracker scan-ats --limit 200               # Max 200 companies per ATS
    tracker scan-ats --dry-run                 # Preview only
    tracker scan-ats --verbose                 # Show fetch errors
`);
        return;
    }

    const valueOf = (flag: string): string | null => {
        const idx = args.indexOf(flag);
        if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) return args[idx + 1];
        const kv = args.find(a => a.startsWith(flag + '='));
        return kv ? kv.split('=').slice(1).join('=') : null;
    };

    const sinceDays = Number(valueOf('--since')) || 3;
    const limit = Number(valueOf('--limit')) || Infinity;
    const atsArg = valueOf('--ats');
    const ats = atsArg ? atsArg.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : undefined;
    const dryRun = args.includes('--dry-run');
    const verbose = args.includes('--verbose');

    const result = await reverseAtsScan({ sinceDays, limit, ats, dryRun, verbose });

    console.log(`\n${'━'.repeat(45)}`);
    console.log(`Reverse ATS Scan — ${result.date}`);
    console.log(`${'━'.repeat(45)}`);
    console.log(`Companies scanned:  ${result.totalCompanies}`);
    console.log(`Unreachable boards: ${result.totalErrors}`);
    console.log(`New matches:        ${result.newMatches}`);
    console.log(`Skipped:            ${result.skipped.ineligible} ineligible, ` +
        `${result.skipped.duplicate} duplicate, ${result.skipped.unknownDate} without a posting date`);

    if (result.rejectionReasons.length > 0) {
        console.log('\nWhy postings were rejected:');
        for (const reason of result.rejectionReasons) console.log(`  - ${reason}`);
    }

    console.log(`\nCandidate policy: ${result.candidatePolicy.source === 'profile' ? 'config/profile.yml' : 'none (no salary/role policy applied)'}`);
    for (const warning of result.candidatePolicy.warnings) console.log(`  ℹ  ${warning}`);

    if (result.offers.length === 0) {
        console.log('\nNothing new.');
        return;
    }

    result.offers.sort((a, b) => (b.postedAt || 0) - (a.postedAt || 0));
    console.log('\nNew offers:');
    for (const o of result.offers) {
        const posted = o.postedAt ? new Date(o.postedAt).toISOString().slice(0, 10) : 'n/a';
        console.log(`  + [${o.source}] ${posted} | ${o.company} | ${o.title} | ${o.location || 'N/A'}`);
        console.log(`    ${o.url}`);
    }

    if (dryRun) {
        console.log('\n(dry run — run without --dry-run to save results)');
        return;
    }

    const saved = result.saved;
    if (!saved || saved.added === 0) {
        console.log('\nEverything found is already recorded — nothing new was written.');
        return;
    }
    console.log(`\nSaved ${saved.added} new offer(s) to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}` +
        (saved.duplicates > 0 ? ` (${saved.duplicates} already recorded, not duplicated)` : ''));
    console.log(`\n→ Run tracker evaluate to evaluate new offers.`);
}
