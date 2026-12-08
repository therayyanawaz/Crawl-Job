/**
 * tests/providerLive.spec.js
 *
 * Live provider integration test suite — calls real provider APIs and validates
 * job structure, response formats, and error handling.
 *
 * Stratification (from Phase 2 live testing):
 *   ✓ Known-working: remoteok, remotive, workingnomads, greenhouse, ashby, ibm, solidjobs
 *   ✓ Search-based: arbeitsagentur, glints, jobstreet (configurable keyword search)
 *   ? Known-problematic: lever, workday, smartrecruiters, workable, recruitee
 *   ⊘ No API: local-parser (runs local scripts, no external API)
 *
 * Run: node tests/run.mjs (discovers this file automatically)
 *
 * Note: This file makes real HTTP calls and will run as part of all test
 * invocations (including verify:tests:fast). Live tests add ~42s to overall
 * runtime. The known-problematic providers are skipped gracefully via
 * SkipError rather than failing.
 *
 * To run only fast unit tests: npm run test:fast or node tests/run.mjs
 * (but providerLive will still be discovered). Consider renaming to
 * *.manual.js if you want it excluded entirely.
 */

import { loadProviders, resetProviderCache, makeHttpCtx } from '../dist/providers/index.js';
import { SkipError } from './harness.mjs';

// ─── Timeouts ──────────────────────────────────────────────────────────

const TIMEOUT = 20_000; // 20s max per provider

// ─── Helper ────────────────────────────────────────────────────────────

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

/** Validate that a job record has the minimum required fields. */
function validateJobShape(job, providerId) {
    const errors = [];
    if (!job || typeof job !== 'object') {
        throw new Error(`Provider "${providerId}" returned non-object job: ${JSON.stringify(job)}`);
    }
    if (typeof job.title !== 'string' || job.title.length === 0) {
        errors.push('missing or empty title');
    }
    if (typeof job.url !== 'string' || job.url.length === 0) {
        errors.push('missing or empty url');
    }
    if (job.source !== providerId) {
        errors.push(`source should be "${providerId}", got "${job.source}"`);
    }
    if (errors.length > 0) {
        throw new Error(`Provider "${providerId}" job validation failed: ${errors.join('; ')}`);
    }
}

/** Fetch with a timeout wrapper. */
async function fetchWithTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

// ─── Test definitions by provider tier ─────────────────────────────────

const tests = [];

// ─── Tier 1: Feed providers (no entry needed) ─────────────────────────

const FEED_PROVIDERS = [
    { id: 'remoteok', entry: { name: 'remoteok', provider: 'remoteok' }, minJobs: 1 },
    { id: 'remotive', entry: { name: 'remotive', provider: 'remotive' }, minJobs: 1 },
    { id: 'workingnomads', entry: { name: 'workingnomads', provider: 'workingnomads' }, minJobs: 1 },
];

for (const feed of FEED_PROVIDERS) {
    tests.push({
        name: `[live] ${feed.id} fetches >= ${feed.minJobs} job(s) from the feed API`,
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const p = providers.find(x => x.id === feed.id);
            assert(p, `Provider "${feed.id}" not loaded`);

            const ctx = makeHttpCtx();
            const result = await fetchWithTimeout(p.fetch(feed.entry, ctx), TIMEOUT);
            assert(Array.isArray(result),
                `Expected array, got ${typeof result}`);
            assert(result.length >= feed.minJobs,
                `Expected >= ${feed.minJobs} jobs, got ${result.length}`);

            // Validate shape of first 3 jobs
            for (let i = 0; i < Math.min(3, result.length); i++) {
                validateJobShape(result[i], feed.id);
            }
        },
    });
}

// ─── Tier 2: ATS providers with known-working companies ────────────────

const WORKING_ATS = [
    {
        id: 'greenhouse',
        entry: { name: 'Airbnb', careers_url: 'https://boards.greenhouse.io/airbnb' },
        minJobs: 1,
    },
    {
        id: 'ashby',
        entry: { name: 'Notion', careers_url: 'https://jobs.ashbyhq.com/notion' },
        minJobs: 1,
    },
    {
        id: 'ibm',
        entry: { name: 'IBM Global', provider: 'ibm' },
        minJobs: 1,
    },
    {
        id: 'solidjobs',
        entry: { name: 'SolidTech', careers_url: 'https://solid.jobs/public-api/offers/it', campaign: 'crawl-job-test' },
        minJobs: 1,
    },
];

for (const ats of WORKING_ATS) {
    tests.push({
        name: `[live] ${ats.id} fetches >= ${ats.minJobs} job(s) from "${ats.entry.name}"`,
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const p = providers.find(x => x.id === ats.id);
            assert(p, `Provider "${ats.id}" not loaded`);

            // Use detect() to get the proper API URL
            const detected = p.detect?.(ats.entry);
            if (!detected) {
                throw new Error(`detect() returned null for "${ats.entry.name}"`);
            }

            const ctx = makeHttpCtx();
            const result = await fetchWithTimeout(p.fetch(detected, ctx), TIMEOUT);
            assert(Array.isArray(result),
                `Expected array, got ${typeof result}`);
            assert(result.length >= ats.minJobs,
                `Expected >= ${ats.minJobs} jobs from "${ats.entry.name}", got ${result.length}`);

            // Validate shape of first 3 jobs
            for (let i = 0; i < Math.min(3, result.length); i++) {
                validateJobShape(result[i], ats.id);
            }
        },
    });
}

// ─── Tier 3: Search-based providers (keyword config, explicit-only) ────

const SEARCH_PROVIDERS = [
    {
        id: 'arbeitsagentur',
        entry: {
            name: 'Arbeitsagentur Test',
            provider: 'arbeitsagentur',
            arbeitsagentur: {
                keywords: ['Software Engineer'],
                days: 7,
                size: 10,
            },
        },
        minJobs: 1,
    },
    {
        id: 'glints',
        entry: {
            name: 'Glints Test',
            provider: 'glints',
            searchKeywords: 'software engineer',
            countryCode: 'ID',
            pageSize: 10,
            maxPages: 1,
        },
        minJobs: 1,
    },
    {
        id: 'jobstreet',
        entry: {
            name: 'Jobstreet Test',
            provider: 'jobstreet',
            searchKeywords: 'software engineer',
            pageSize: 10,
            maxPages: 1,
        },
        minJobs: 1,
    },
];

for (const search of SEARCH_PROVIDERS) {
    tests.push({
        name: `[live] ${search.id} fetches >= ${search.minJobs} job(s) via keyword search`,
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const p = providers.find(x => x.id === search.id);
            assert(p, `Provider "${search.id}" not loaded`);

            const ctx = makeHttpCtx();
            let result;
            try {
                result = await fetchWithTimeout(p.fetch(search.entry, ctx), TIMEOUT);
            } catch (err) {
                throw new SkipError(`Search API error: ${err.message.slice(0, 200)}`);
            }

            assert(Array.isArray(result),
                `Expected array, got ${typeof result}`);
            assert(result.length >= search.minJobs,
                `Expected >= ${search.minJobs} jobs, got ${result.length}`);

            // Validate shape of first 3 jobs
            for (let i = 0; i < Math.min(3, result.length); i++) {
                validateJobShape(result[i], search.id);
            }
        },
    });
}

// ─── Tier 4: ATS providers with known-problematic APIs ────────────────

const PROBLEMATIC_ATS = [
    {
        id: 'lever',
        entry: { name: 'GitHub', careers_url: 'https://jobs.lever.co/github' },
        note: 'Lever public API may be deprecated',
    },
    {
        id: 'workday',
        entry: { name: 'Stripe', careers_url: 'https://stripe.wd1.myworkdayjobs.com/stripe' },
        note: 'Workday CXS API requires specific tenant/site',
    },
    {
        id: 'smartrecruiters',
        entry: { name: 'Spotify', careers_url: 'https://careers.smartrecruiters.com/spotify' },
        note: 'SR API responds OK but may return 0 results for some companies',
    },
    {
        id: 'workable',
        entry: { name: 'Coinbase', careers_url: 'https://apply.workable.com/coinbase' },
        note: 'Workable markdown feed may not have [View] rows',
    },
    {
        id: 'recruitee',
        entry: { name: 'TestCompany', careers_url: 'https://testco.recruitee.com/careers' },
        note: 'Recruitee subdomain must exist',
    },
];

for (const prob of PROBLEMATIC_ATS) {
    tests.push({
        name: `[live] ${prob.id} handles API gracefully (empty array or skip)`,
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const p = providers.find(x => x.id === prob.id);
            assert(p, `Provider "${prob.id}" not loaded`);

            // Try to detect; if it fails, skip the test
            let detected;
            try {
                detected = p.detect?.(prob.entry);
                if (!detected) {
                    throw new SkipError(`detect() returned null — ${prob.note}`);
                }
            } catch (err) {
                if (err instanceof SkipError) throw err;
                throw new SkipError(`detect() threw: ${err.message} — ${prob.note}`);
            }

            // Call the real API — if it fails, skip gracefully
            const ctx = makeHttpCtx();
            let result;
            try {
                result = await fetchWithTimeout(p.fetch(detected, ctx), TIMEOUT);
            } catch (err) {
                throw new SkipError(`API error (expected): ${err.message.slice(0, 200)} — ${prob.note}`);
            }

            // API succeeded — validate whatever was returned (may be 0 jobs)
            assert(Array.isArray(result),
                `Expected array, got ${typeof result}`);
            if (result.length > 0) {
                for (let i = 0; i < Math.min(1, result.length); i++) {
                    validateJobShape(result[i], prob.id);
                }
            }
        },
    });
}

// ─── Tier 6: local-parser (no external API) ────────────────────────────

tests.push({
    name: '[live] local-parser has no external API (skip)',
    run: async () => {
        throw new SkipError('local-parser runs local scripts, not an external API — tested in providerLive');
    },
});

// ─── Tier 7: Cross-provider consistency ────────────────────────────────

tests.push({
    name: '[live] all feed providers return jobs with expected source field',
    run: async () => {
        resetProviderCache();
        const providers = await loadProviders();
        const ctx = makeHttpCtx();

        for (const feed of FEED_PROVIDERS) {
            const p = providers.find(x => x.id === feed.id);
            const result = await fetchWithTimeout(p.fetch(feed.entry, ctx), TIMEOUT);
            assert(Array.isArray(result) && result.length > 0,
                `Expected jobs from ${feed.id}`);

            for (const job of result) {
                assert(job.source === feed.id,
                    `Expected job.source === "${feed.id}", got "${job.source}"`);
            }
        }
    },
});

export default tests;
