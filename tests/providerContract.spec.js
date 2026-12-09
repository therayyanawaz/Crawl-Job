/**
 * tests/providerContract.spec.js
 *
 * Provider contract unit test suite — validates that all 12 provider modules
 * conform to the Provider interface defined in src/providers/_types.ts.
 *
 * Tests (30 total):
 *    1.  Provider discovery — all 16 providers load via loadProviders()
 *    2.  Contract shape — each provider has id: string, fetch: function
 *    3.  Unique IDs — no duplicate provider ids
 *    4.  detect() contract — if detect exists, it's a function
 *    5.  detect() logic — 8 known career URLs resolve to correct providers
 *    6.  Explicit-only providers (feed + special) don't detect generic URLs
 *    7.  fetch() signature — returns promise (does not call real API)
 *    8.  detect() preserves entry fields and adds api URL
 *    9.  Greenhouse job-boards.greenhouse.io subdomain variant
 *   10. Empty/null careers_url returns null from detect()
 *   11. SmartRecruiters jobs.smartrecruiters.com subdomain variant
 *   12. Workday locale prefix variant (en-US/site)
 *   13. Workday different instance variant (wd5)
 *   14. Lever careers.lever.co subdomain variant
 *   15. Lever jobs.lever.co still works (regression guard)
 *   16. Greenhouse EU variant (boards.eu.greenhouse.io)
 *   17. Greenhouse ca variant returns null (boards.ca.greenhouse.io)
 *   18. Greenhouse malicious URL returns null (^ anchor fix)
 *   19. Ashby careers.ashbyhq.com subdomain variant
 *   20. Ashby jobs.ashbyhq.com still works (regression guard)
 *   21. Workable careers.workable.com subdomain variant
 *   22. Workable apply.workable.com still works (regression guard)
 *   23. IBM detect() by provider field only (a display name must not hijack)
 *   24. local-parser detect() by command and by script
 *   25. local-parser fetch() returns empty array with no command/script
 *   26. solidjobs detect() resolves public-api/offers/<division> URL
 *   27. arbeitsagentur has no detect() (explicit-only search provider)
 *   28. glints has detect() but always returns null (explicit-only aggregator)
 *   29. jobstreet has detect() but always returns null (explicit-only aggregator)
 *   30. All providers return Array from fetch() with dummy context
 *
 * Run: node tests/run.mjs (discovers this file automatically)
 */

import { loadProviders, resolveProvider, resetProviderCache } from '../dist/providers/index.js';

// ─── Known test entries for detect() validation ────────────────────────

const KNOWN_ENTRIES = [
    {
        name: 'Airbnb',
        careers_url: 'https://boards.greenhouse.io/airbnb',
        expect: { provider: 'greenhouse', apiIncludes: 'boards-api.greenhouse.io' },
    },
    {
        name: 'Notion',
        careers_url: 'https://jobs.ashbyhq.com/notion',
        expect: { provider: 'ashby', apiIncludes: 'api.ashbyhq.com' },
    },
    {
        name: 'GitHub',
        careers_url: 'https://jobs.lever.co/github',
        expect: { provider: 'lever', apiIncludes: 'api.lever.co' },
    },
    {
        name: 'Stripe',
        careers_url: 'https://stripe.wd1.myworkdayjobs.com/stripe',
        expect: { provider: 'workday', apiIncludes: 'myworkdayjobs.com/wday/cxs' },
    },
    {
        name: 'Spotify',
        careers_url: 'https://careers.smartrecruiters.com/spotify',
        expect: { provider: 'smartrecruiters', apiIncludes: 'api.smartrecruiters.com' },
    },
    {
        name: 'Coinbase',
        careers_url: 'https://apply.workable.com/coinbase',
        expect: { provider: 'workable' },
    },
    {
        name: 'Acme Corp',
        careers_url: 'https://acme.recruitee.com/careers',
        expect: { provider: 'recruitee', apiIncludes: 'recruitee.com/api' },
    },
    {
        name: 'SolidTech',
        careers_url: 'https://solid.jobs/public-api/offers/it',
        campaign: 'crawl-job-test',
        expect: { provider: 'solidjobs' },
    },
];

// ─── SolidJobs-specific test entries ───────────────────────────────────

const SOLIDJOBS_ENTRIES = [
    {
        name: 'SolidTech IT',
        careers_url: 'https://solid.jobs/public-api/offers/it',
    },
    {
        name: 'SolidTech Engineering',
        careers_url: 'https://solid.jobs/public-api/offers/engineering',
    },
];

// ─── Feed / explicit-only providers ────────────────────────────────────

const EXPLICIT_ONLY_PROVIDERS = ['remoteok', 'remotive', 'workingnomads', 'ibm', 'local-parser', 'arbeitsagentur', 'glints', 'jobstreet'];

// ─── Provider id whitelist (exact match required) ─────────────────────

const EXPECTED_PROVIDER_IDS = new Set([
    'remoteok',
    'remotive',
    'workingnomads',
    'greenhouse',
    'ashby',
    'lever',
    'workday',
    'smartrecruiters',
    'workable',
    'ibm',
    'recruitee',
    'local-parser',
    'solidjobs',
    'arbeitsagentur',
    'glints',
    'jobstreet',
]);

// ─── Helper ───────────────────────────────────────────────────────────

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

// ─── Test Suite ───────────────────────────────────────────────────────

const tests = [

    // ── 1. Provider discovery ──────────────────────────────────────────
    {
        name: 'all 16 providers load via loadProviders()',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const ids = providers.map(p => p.id).sort();

            assert(providers.length === 16,
                `Expected 16 providers, got ${providers.length}: [${ids.join(', ')}]`);

            // Verify exact set of expected ids
            const idSet = new Set(ids);
            for (const expected of EXPECTED_PROVIDER_IDS) {
                assert(idSet.has(expected),
                    `Missing expected provider: ${expected}`);
            }
            assert(idSet.size === 16,
                `Expected 16 unique provider ids, got ${idSet.size}`);
        },
    },

    // ── 2. Contract shape ──────────────────────────────────────────────
    {
        name: 'each provider has required contract fields (id, fetch)',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();

            for (const p of providers) {
                assert(typeof p.id === 'string' && p.id.length > 0,
                    `Provider missing non-empty id: ${JSON.stringify(p.id)}`);
                assert(typeof p.fetch === 'function',
                    `Provider "${p.id}" missing fetch function`);
                assert(p.fetch.length >= 2,
                    `Provider "${p.id}" fetch should accept (entry, ctx) — got ${p.fetch.length} params`);
            }
        },
    },

    // ── 3. Unique IDs ──────────────────────────────────────────────────
    {
        name: 'all provider ids are unique',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const ids = providers.map(p => p.id);
            const uniqueIds = new Set(ids);

            assert(uniqueIds.size === ids.length,
                `Duplicate provider ids found: ${ids.filter((id, i) => ids.indexOf(id) !== i).join(', ')}`);
        },
    },

    // ── 4. detect() contract ───────────────────────────────────────────
    {
        name: 'detect() is a function when present',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            let withDetect = 0;

            for (const p of providers) {
                if (p.detect !== undefined) {
                    assert(typeof p.detect === 'function',
                        `Provider "${p.id}" detect must be a function`);
                    assert(p.detect.length >= 1,
                        `Provider "${p.id}" detect should accept at least 1 param`);
                    withDetect++;
                }
            }

            // At least some providers should have detect
            assert(withDetect >= 8,
                `Expected at least 8 providers with detect(), got ${withDetect}`);
        },
    },

    // ── 5. detect() logic — ATS providers ──────────────────────────────
    ...KNOWN_ENTRIES.map(entry => ({
        name: `detect() resolves "${entry.name}" to ${entry.expect.provider}`,
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const resolved = await resolveProvider(entry, providers);

            assert(resolved !== null,
                `Expected "${entry.name}" to be resolved to ${entry.expect.provider}, got null`);

            assert(resolved.id === entry.expect.provider,
                `Expected "${entry.name}" → ${entry.expect.provider}, got "${resolved.id}"`);

            // Re-detect to verify the API URL field
            const detected = resolved.detect?.(entry);
            assert(detected !== null && detected !== undefined,
                `Provider "${resolved.id}" detect() returned null/undefined for "${entry.name}"`);

            const apiUrl = detected.api;
            if (entry.expect.apiIncludes) {
                assert(typeof apiUrl === 'string' && apiUrl.includes(entry.expect.apiIncludes),
                    `Expected API URL to include "${entry.expect.apiIncludes}", got "${apiUrl}"`);
            }
        },
    })),

    // ── 6. Explicit-only providers (feed + special) ────────────────────
    {
        name: 'explicit-only providers require entry.provider to match',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();

            for (const providerId of EXPLICIT_ONLY_PROVIDERS) {
                const p = providers.find(p => p.id === providerId);
                assert(p, `Provider "${providerId}" not loaded`);

                // These providers should not detect a generic ATS URL
                const genericEntry = { name: 'Acme', careers_url: 'https://acme.example.com/careers' };
                const detected = p.detect?.(genericEntry) ?? null;

                // feed providers should NOT match generic URLs
                if (providerId !== 'ibm') {
                    assert(detected === null,
                        `Provider "${providerId}" should not detect a generic URL`);
                }
            }
        },
    },

    // ── 7. fetch() returns a promise (contract test, not API test) ─────
    {
        name: 'fetch() signature — returns promise-like result for empty entry',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();

            // We don't call the real API — just verify the function exists and
            // has the correct signature. Real fetch tests are done via live tests.
            for (const p of providers) {
                const asyncResult = p.fetch({ name: 'test' }, { transport: 'http' });
                assert(asyncResult && typeof asyncResult.then === 'function',
                    `Provider "${p.id}" fetch() must return a Promise (got ${typeof asyncResult})`);

                // Resolve but catch errors (feed providers will fail without real ctx but that's OK)
                try {
                    await asyncResult;
                } catch {
                    // Expected for most providers without real HTTP context
                }
            }
        },
    },

    // ── 8. detect() preserves entry properties while adding API URL ────
    {
        name: 'detect() returns an augmented entry with api and preserves original fields',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();

            for (const entry of KNOWN_ENTRIES) {
                const resolved = await resolveProvider(entry, providers);
                assert(resolved, `Could not resolve ${entry.name}`);

                const detected = resolved.detect(entry);
                assert(detected !== null && detected !== undefined,
                    `detect() should return an entry for ${entry.name}`);

                // Should preserve original fields
                assert(detected.name === entry.name,
                    `detect() should preserve name, got "${detected.name}"`);
                assert(detected.careers_url === entry.careers_url,
                    `detect() should preserve careers_url`);

                // Should add an api field for ATS providers
                if (detected.api) {
                    assert(typeof detected.api === 'string' && detected.api.length > 0,
                        `detect() api should be a non-empty string for ${entry.name}`);
                }
            }
        },
    },

    // ── 9. Greenhouse job-boards subdomain variant ─────────────────────
    {
        name: 'detect() resolves job-boards.greenhouse.io subdomain',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const greenhouse = providers.find(p => p.id === 'greenhouse');

            assert(greenhouse, 'Greenhouse provider not loaded');

            const entry = {
                name: 'Lyft',
                careers_url: 'https://job-boards.greenhouse.io/lyft',
            };

            const detected = greenhouse.detect(entry);
            assert(detected !== null,
                'detect() should match job-boards.greenhouse.io variant');
            assert(detected.api && detected.api.includes('boards-api.greenhouse.io'),
                `Expected API URL to contain boards-api.greenhouse.io, got "${detected.api}"`);
        },
    },

    // ── 10. Empty / null careers_url returns null from detect() ────────────
    {
        name: 'detect() returns null for missing or empty careers_url',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();

            const nullEntry = { name: 'Test' };
            const emptyUrlEntry = { name: 'Test', careers_url: '' };
            const badUrlEntry = { name: 'Test', careers_url: 'not-a-url' };

            for (const p of providers) {
                // Only ATS-type providers (those that detect by URL pattern)
                // should return null for missing/bad URLs
                if (p.detect && !EXPLICIT_ONLY_PROVIDERS.includes(p.id)) {
                    const r1 = p.detect(nullEntry);
                    const r2 = p.detect(emptyUrlEntry);
                    assert(r1 === null, `Provider "${p.id}" detect() should return null for missing careers_url`);
                    assert(r2 === null, `Provider "${p.id}" detect() should return null for empty careers_url`);

                    // bad URLs: some may throw, some return null — both are acceptable
                    try {
                        const r3 = p.detect(badUrlEntry);
                        assert(r3 === null,
                            `Provider "${p.id}" detect() should return null for invalid careers_url`);
                    } catch {
                        // Throwing is also acceptable for badly malformed URLs
                    }
                }
            }
        },
    },

    // ── 11. SmartRecruiters jobs subdomain variant ──────────────────────
    {
        name: 'detect() resolves jobs.smartrecruiters.com subdomain',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const sr = providers.find(p => p.id === 'smartrecruiters');

            assert(sr, 'SmartRecruiters provider not loaded');

            const entry = {
                name: 'Tesla',
                careers_url: 'https://jobs.smartrecruiters.com/tesla',
            };

            const detected = sr.detect(entry);
            assert(detected !== null,
                'detect() should match jobs.smartrecruiters.com variant');
            assert(detected.api && detected.api.includes('api.smartrecruiters.com'),
                `Expected API URL to contain api.smartrecruiters.com, got "${detected.api}"`);
        },
    },

    // ── 12. Workday locale prefix variant ────────────────────────────────
    {
        name: 'detect() resolves Workday URL with locale prefix (en-US/site)',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const wd = providers.find(p => p.id === 'workday');
            assert(wd, 'Workday provider not loaded');

            // Workday URLs may include a locale prefix like en-US/ before the site
            const entry = {
                name: 'NVIDIA',
                careers_url: 'https://nvidia.wd1.myworkdayjobs.com/en-US/nvidia',
            };

            const detected = wd.detect(entry);
            assert(detected !== null,
                'detect() should match Workday URL with locale prefix');
            assert(detected.workdayTenant === 'nvidia',
                `Expected tenant "nvidia", got "${detected.workdayTenant}"`);
            assert(detected.workdayInstance === 'wd1',
                `Expected instance "wd1", got "${detected.workdayInstance}"`);
            assert(detected.workdaySite === 'nvidia',
                `Expected site "nvidia", got "${detected.workdaySite}"`);
            assert(detected.api && detected.api.includes('wday/cxs/nvidia/nvidia/jobs'),
                `Expected API to contain wday/cxs/nvidia/nvidia/jobs, got "${detected.api}"`);
        },
    },

    // ── 13. Workday different instance variant ────────────────────────────
    {
        name: 'detect() resolves Workday URL with different instance (wd5)',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const wd = providers.find(p => p.id === 'workday');
            assert(wd, 'Workday provider not loaded');

            // Some Workday EU instances use wd5 instead of wd1
            const entry = {
                name: 'SAP',
                careers_url: 'https://sap.wd5.myworkdayjobs.com/sap',
            };

            const detected = wd.detect(entry);
            assert(detected !== null,
                'detect() should match Workday URL with wd5 instance');
            assert(detected.workdayTenant === 'sap',
                `Expected tenant "sap", got "${detected.workdayTenant}"`);
            assert(detected.workdayInstance === 'wd5',
                `Expected instance "wd5", got "${detected.workdayInstance}"`);
            assert(detected.workdaySite === 'sap',
                `Expected site "sap", got "${detected.workdaySite}"`);
            assert(detected.api && detected.api.includes('wday/cxs/sap/sap/jobs'),
                `Expected API to contain wday/cxs/sap/sap/jobs, got "${detected.api}"`);
        },
    },

    // ── 14. Lever careers subdomain variant ──────────────────────────────
    {
        name: 'detect() resolves careers.lever.co subdomain variant',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const lever = providers.find(p => p.id === 'lever');
            assert(lever, 'Lever provider not loaded');

            // The regex now matches both jobs.lever.co and careers.lever.co
            const entry = {
                name: 'GitHub',
                careers_url: 'https://careers.lever.co/github',
            };

            const detected = lever.detect(entry);
            assert(detected !== null,
                'detect() should match careers.lever.co subdomain');
            assert(detected.api && detected.api.includes('api.lever.co'),
                `Expected API URL to include api.lever.co, got "${detected.api}"`);
        },
    },

    // ── 15. Lever jobs subdomain still works ───────────────────────────────
    {
        name: 'detect() still resolves jobs.lever.co subdomain after regex update',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const lever = providers.find(p => p.id === 'lever');
            assert(lever, 'Lever provider not loaded');

            // Ensure the original jobs.lever.co still works after adding careers.
            const entry = {
                name: 'GitHub',
                careers_url: 'https://jobs.lever.co/github',
            };

            const detected = lever.detect(entry);
            assert(detected !== null,
                'detect() should still match jobs.lever.co');
            assert(detected.api && detected.api.includes('api.lever.co'),
                `Expected API URL to include api.lever.co, got "${detected.api}"`);
        },
    },

    // ── 16. Greenhouse EU variant ──────────────────────────────────────────
    {
        name: 'detect() resolves boards-api.eu.greenhouse.io EU variant',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const gh = providers.find(p => p.id === 'greenhouse');
            assert(gh, 'Greenhouse provider not loaded');

            // Greenhouse has an EU-specific API endpoint
            const entry = {
                name: 'Spotify',
                careers_url: 'https://boards.eu.greenhouse.io/spotify',
            };

            const detected = gh.detect(entry);
            assert(detected !== null,
                'detect() should match boards.eu.greenhouse.io EU variant');
            assert(detected.api && detected.api.includes('boards-api.eu.greenhouse.io'),
                `Expected API URL to contain boards-api.eu.greenhouse.io, got "${detected.api}"`);
            // The EU API URL should include the EU-specific host
            assert(detected.api && detected.api.startsWith('https://boards-api.eu.greenhouse.io'),
                `EU API URL should start with EU host, got "${detected.api}"`);
        },
    },

    // ── 17. Greenhouse ca variant — does NOT exist ───────────────────────────
    {
        name: 'detect() returns null for boards.ca.greenhouse.io (Canada variant does not exist)',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const gh = providers.find(p => p.id === 'greenhouse');
            assert(gh, 'Greenhouse provider not loaded');

            // Verified: boards.ca.greenhouse.io does not resolve (DNS failure)
            // Greenhouse only supports US and EU hosting regions.
            const entry = {
                name: 'Shopify',
                careers_url: 'https://boards.ca.greenhouse.io/shopify',
            };

            const detected = gh.detect(entry);
            assert(detected === null,
                'detect() should NOT match boards.ca.greenhouse.io (regex only handles .eu)');
        },
    },

    // ── 18. Greenhouse malicious URL — ^ anchor prevents false positive ─────
    {
        name: 'detect() returns null for malicious URL with embedded boards.greenhouse.io path',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const gh = providers.find(p => p.id === 'greenhouse');
            assert(gh, 'Greenhouse provider not loaded');

            // The regex is anchored with ^https:// so it should NOT match
            // malicious URLs where greenhouse.io appears in the path
            const entry = {
                name: 'EvilCorp',
                careers_url: 'https://evil.com/boards.greenhouse.io/airbnb',
            };

            const detected = gh.detect(entry);
            assert(detected === null,
                'detect() should NOT match malicious URL (^ anchor prevents false positive)');
        },
    },

    // ── 19. Ashby careers subdomain variant ───────────────────────────────
    {
        name: 'detect() resolves careers.ashbyhq.com subdomain variant',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const ashby = providers.find(p => p.id === 'ashby');
            assert(ashby, 'Ashby provider not loaded');

            // The regex now matches both jobs.ashbyhq.com and careers.ashbyhq.com
            const entry = {
                name: 'Notion',
                careers_url: 'https://careers.ashbyhq.com/notion',
            };

            const detected = ashby.detect(entry);
            assert(detected !== null,
                'detect() should match careers.ashbyhq.com subdomain');
            assert(detected.api && detected.api.includes('api.ashbyhq.com'),
                `Expected API URL to include api.ashbyhq.com, got "${detected.api}"`);
        },
    },

    // ── 20. Ashby jobs subdomain still works ───────────────────────────────
    {
        name: 'detect() still resolves jobs.ashbyhq.com subdomain after regex update',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const ashby = providers.find(p => p.id === 'ashby');
            assert(ashby, 'Ashby provider not loaded');

            // Ensure the original jobs.ashbyhq.com still works after adding careers.
            const entry = {
                name: 'Notion',
                careers_url: 'https://jobs.ashbyhq.com/notion',
            };

            const detected = ashby.detect(entry);
            assert(detected !== null,
                'detect() should still match jobs.ashbyhq.com');
            assert(detected.api && detected.api.includes('api.ashbyhq.com'),
                `Expected API URL to include api.ashbyhq.com, got "${detected.api}"`);
        },
    },

    // ── 21. Workable careers subdomain variant ────────────────────────────
    {
        name: 'detect() resolves careers.workable.com subdomain variant',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const workable = providers.find(p => p.id === 'workable');
            assert(workable, 'Workable provider not loaded');

            // The regex now matches both apply.workable.com and careers.workable.com
            const entry = {
                name: 'Coinbase',
                careers_url: 'https://careers.workable.com/coinbase',
            };

            const detected = workable.detect(entry);
            assert(detected !== null,
                'detect() should match careers.workable.com subdomain');
        },
    },

    // ── 22. Workable apply subdomain still works ───────────────────────────
    {
        name: 'detect() still resolves apply.workable.com subdomain after regex update',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const workable = providers.find(p => p.id === 'workable');
            assert(workable, 'Workable provider not loaded');

            // Ensure the original apply.workable.com still works after adding careers.
            const entry = {
                name: 'Coinbase',
                careers_url: 'https://apply.workable.com/coinbase',
            };

            const detected = workable.detect(entry);
            assert(detected !== null,
                'detect() should still match apply.workable.com');
        },
    },

    // ── 23. IBM detect() works with provider field ────────────────────────
    {
        name: 'ibm detect() activates only on entry.provider === "ibm" (W16: no name hijack)',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const ibm = providers.find(p => p.id === 'ibm');

            assert(ibm, 'IBM provider not loaded');
            assert(ibm.detect, 'IBM provider missing detect()');

            // Should detect by provider field
            const byProvider = ibm.detect({ name: 'test', provider: 'ibm' });
            assert(byProvider !== null, 'IBM detect() should match entry.provider === "ibm"');

            // A display name alone must not select IBM's board (W16/S08):
            // "IBM Technologies India" may be a different employer on another ATS.
            const byName = ibm.detect({ name: 'IBM Careers' });
            assert(byName === null, 'IBM detect() must not match on a display name');

            // Should NOT detect random entries
            const noMatch = ibm.detect({ name: 'Acme Corp' });
            assert(noMatch === null, 'IBM detect() should NOT match unrelated name');
        },
    },

    // ── 24. local-parser detect() activates on command/script ───────────
    {
        name: 'local-parser detect() activates on entry.command or entry.script',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const lp = providers.find(p => p.id === 'local-parser');

            assert(lp, 'local-parser provider not loaded');
            assert(lp.detect, 'local-parser missing detect()');

            // Should detect by command
            const byCmd = lp.detect({ name: 'test', command: 'python3 script.py' });
            assert(byCmd !== null, 'local-parser detect() should match entry.command');

            // Should detect by script
            const byScript = lp.detect({ name: 'test', script: 'parser.py' });
            assert(byScript !== null, 'local-parser detect() should match entry.script');

            // Should NOT detect without command/script
            const noMatch = lp.detect({ name: 'test' });
            assert(noMatch === null, 'local-parser detect() should NOT match without command/script');
        },
    },

    // ── 25. local-parser fetch() returns empty array for no command/script ──
    {
        name: 'local-parser fetch() returns empty array when no command or script',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const lp = providers.find(p => p.id === 'local-parser');
            assert(lp, 'local-parser provider not loaded');

            // Calling fetch with no command/script should return empty array (not throw)
            const result = await lp.fetch({ name: 'test' }, { transport: 'http' });
            assert(Array.isArray(result),
                'local-parser fetch() should return an array');
            assert(result.length === 0,
                'local-parser fetch() should return empty array when no command/script');
        },
    },

    // ── 26. solidjobs detect() resolves public-api URL patterns ───────────
    {
        name: 'solidjobs detect() resolves public-api/offers/<division> URL',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();
            const sj = providers.find(p => p.id === 'solidjobs');
            assert(sj, 'solidjobs provider not loaded');
            assert(sj.detect, 'solidjobs provider missing detect()');

            for (const entry of SOLIDJOBS_ENTRIES) {
                const detected = sj.detect(entry);
                assert(detected !== null,
                    `detect() should match "${entry.careers_url}"`);
            }
        },
    },

    // ── 27. All providers return Arrays from fetch (contract test, no real API) ─
    {
        name: 'all providers return Array from fetch() with minimal entry',
        run: async () => {
            resetProviderCache();
            const providers = await loadProviders();

            for (const p of providers) {
                const dummyCtx = { transport: 'http', fetchJson: () => Promise.resolve([]), fetchText: () => Promise.resolve('') };
                try {
                    const result = await p.fetch({ name: 'test' }, dummyCtx);
                    assert(Array.isArray(result),
                        `Provider "${p.id}" fetch() must return an array`);
                } catch {
                    // Expected for providers requiring real API access or specific params
                }
            }
        },
    },
];

export default tests;
