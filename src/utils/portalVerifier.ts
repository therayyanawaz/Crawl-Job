/**
 * src/utils/portalVerifier.ts
 *
 * ATS slug validator for portal configuration.
 * Ported from career-ops/verify-portals.mjs.
 *
 * Probes public Greenhouse / Ashby / Lever endpoints for a company's slug
 * (or candidate slugs derived from its name) and reports which resolve.
 *
 * A 200 that returns an empty job list is reported as "live but empty" —
 * a legitimate state during between-hires periods — kept distinct from an
 * unresolved (404/wrong) slug so a quiet board isn't mistaken for a typo.
 *
 * Usage:
 *   npm run verify:portals          # Sweep tracked_companies in portals config
 *   npm run verify:portals -- --add "Acme Corp"  # Probe slug variants for a name
 *   npm run verify:portals -- --strict           # Exit non-zero on any unresolved slug
 */

import { fetchJson as defaultFetchJson } from '../providers/_http.js';
import { loadPortalConfig } from './portalConfig.js';

// ─── ATS Probe Definitions ───────────────────────────────────────────────────

interface AtsSpec {
    probeUrl: (slug: string) => string;
    jobCount: (json: any) => number | null;
}

export const ATS: Record<string, AtsSpec> = {
    greenhouse: {
        probeUrl: (slug) => `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`,
        jobCount: (json) => (Array.isArray(json?.jobs) ? json.jobs.length : null),
    },
    ashby: {
        probeUrl: (slug) => `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`,
        jobCount: (json) => (Array.isArray(json?.jobs) ? json.jobs.length : null),
    },
    lever: {
        probeUrl: (slug) => `https://api.lever.co/v0/postings/${slug}`,
        jobCount: (json) => (Array.isArray(json) ? json.length : null),
    },
};

// ─── URL Pattern Matching ─────────────────────────────────────────────────────

interface AtsSlugMatch {
    ats: string;
    slug: string;
}

const ATS_URL_PATTERNS: Array<{ ats: string; re: RegExp }> = [
    { ats: 'greenhouse', re: /boards-api\.greenhouse\.io\/v1\/boards\/([^/?#]+)/ },
    { ats: 'greenhouse', re: /job-boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/ },
    { ats: 'greenhouse', re: /boards\.greenhouse\.io\/([^/?#]+)/ },
    { ats: 'ashby', re: /api\.ashbyhq\.com\/posting-api\/job-board\/([^/?#]+)/ },
    { ats: 'ashby', re: /jobs\.ashbyhq\.com\/([^/?#]+)/ },
    { ats: 'lever', re: /api\.lever\.co\/v0\/postings\/([^/?#]+)/ },
    { ats: 'lever', re: /jobs\.lever\.co\/([^/?#]+)/ },
];

/**
 * Identify the ATS and slug embedded in a careers_url or api URL.
 *
 * @param url - A careers_url or api value from portal config.
 * @returns Match, or null for non-ATS URLs (branded pages, Workday, etc.)
 */
export function parseAtsSlug(url: string | undefined | null): AtsSlugMatch | null {
    const text = String(url ?? '');
    for (const { ats, re } of ATS_URL_PATTERNS) {
        const m = text.match(re);
        if (m?.[1]) return { ats, slug: m[1] };
    }
    return null;
}

/**
 * Derive candidate ATS slugs from a company name.
 *
 * Slugs are conventionally the company name lowercased with separators dropped
 * or dashed. Returns deterministic, deduplicated candidates, most-specific first.
 */
export function deriveSlugCandidates(name: string): string[] {
    const lower = String(name ?? '').toLowerCase().trim();
    if (!lower) return [];

    const words = lower
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean);

    if (words.length === 0) return [];

    const candidates = [
        words.join(''),    // acmecorp
        words.join('-'),   // acme-corp
        words.join('_'),   // acme_corp
        words[0],          // acme
    ];

    return [...new Set(candidates)].filter(Boolean);
}

// ─── Probe Result Types ───────────────────────────────────────────────────────

export interface ProbeResult {
    ats: string;
    slug: string;
    url: string;
    status: 'live' | 'empty' | 'missing';
    jobCount?: number;
    httpStatus?: number;
    reason?: string;
}

export interface VerifyCompanyResult extends ProbeResult {
    name: string;
}

// ─── Probing ──────────────────────────────────────────────────────────────────

/**
 * Probe one ATS for one slug and classify the result.
 */
export async function probeSlug(
    ats: string,
    slug: string,
    deps: { fetchJson?: typeof defaultFetchJson } = {}
): Promise<ProbeResult> {
    const { fetchJson = defaultFetchJson } = deps;
    const spec = ATS[ats];
    if (!spec) return { ats, slug, url: '', status: 'missing', reason: `unknown ATS: ${ats}` };

    const url = spec.probeUrl(slug);

    try {
        const json = await fetchJson(url);
        const count = spec.jobCount(json);

        if (count == null) {
            return { ats, slug, url, status: 'missing', reason: 'unexpected response shape' };
        }

        return { ats, slug, url, status: count > 0 ? 'live' : 'empty', jobCount: count };
    } catch (err: any) {
        return {
            ats,
            slug,
            url,
            status: 'missing',
            httpStatus: err?.status,
            reason: err?.message || String(err),
        };
    }
}

/**
 * Verify the ATS slug of each enabled tracked company.
 *
 * Companies whose careers_url/api is not a recognized ATS (branded pages,
 * Workday, job boards) are reported as `skipped`. Probing is sequential to
 * stay gentle on Ashby's rate limit.
 */
export async function verifyCompanies(
    companies: Array<Record<string, any>>,
    deps: { fetchJson?: typeof defaultFetchJson } = {}
): Promise<Array<VerifyCompanyResult | { name: string; status: 'skipped'; reason: string }>> {
    const { fetchJson = defaultFetchJson } = deps;
    const list = Array.isArray(companies) ? companies : [];
    const results: Array<VerifyCompanyResult | { name: string; status: 'skipped'; reason: string }> = [];

    for (const company of list) {
        if (!company || typeof company !== 'object') continue;
        if (company.enabled === false) continue;

        const name = typeof company.name === 'string' ? company.name : '(unnamed)';

        const match = parseAtsSlug(company.api) || parseAtsSlug(company.careers_url);
        if (!match) {
            results.push({
                name,
                status: 'skipped' as const,
                reason: 'no Greenhouse/Ashby/Lever slug in careers_url or api',
            });
            continue;
        }

        const probe = await probeSlug(match.ats, match.slug, { fetchJson });
        results.push({ name, ...probe });
    }

    return results;
}

/**
 * Verify the ATS slugs from the loaded portal configuration.
 */
export async function verifyPortalSlugs(
    deps: { fetchJson?: typeof defaultFetchJson } = {}
): Promise<{
    found: boolean;
    results: Array<VerifyCompanyResult | { name: string; status: 'skipped'; reason: string }>;
}> {
    try {
        const config = loadPortalConfig();
        const companies = Array.isArray(config.tracked_companies) ? config.tracked_companies : [];

        if (companies.length === 0) {
            return { found: false, results: [] };
        }

        const results = await verifyCompanies(companies, deps);
        return { found: true, results };
    } catch {
        return { found: false, results: [] };
    }
}

// ─── CLI Helpers ──────────────────────────────────────────────────────────────

const ICONS: Record<string, string> = {
    live: '✅',
    empty: '🟡',
    missing: '❌',
    skipped: '➖',
};

export function printVerificationResults(
    results: Array<VerifyCompanyResult | { name: string; status: string; reason?: string; ats?: string; slug?: string; jobCount?: number }>
): void {
    for (const r of results) {
        const icon = ICONS[r.status] ?? '?';

        let detail: string;
        switch (r.status) {
            case 'live':
                detail = `${r.ats}/${r.slug} (${r.jobCount} live)`;
                break;
            case 'empty':
                detail = `${r.ats}/${r.slug} (live but empty)`;
                break;
            case 'missing':
                detail = `${r.ats || '?'}/${r.slug || '?'} — ${r.reason || 'unresolved'}`;
                break;
            default:
                detail = r.reason || '';
        }

        console.log(`  ${icon} ${r.name} — ${detail}`);
    }
}

export async function runAddCommand(
    name: string,
    deps: { fetchJson?: typeof defaultFetchJson } = {}
): Promise<void> {
    const { fetchJson = defaultFetchJson } = deps;
    const candidates = deriveSlugCandidates(name);

    if (candidates.length === 0) {
        console.error('verify:portals --add needs a company name');
        process.exit(1);
    }

    console.log(`Probing ${candidates.length} slug candidate(s) for "${name}" across Greenhouse/Ashby/Lever...\n`);

    const hits: ProbeResult[] = [];

    for (const slug of candidates) {
        for (const ats of Object.keys(ATS)) {
            const r = await probeSlug(ats, slug, { fetchJson });
            if (r.status !== 'missing') {
                hits.push(r);
                const icon = ICONS[r.status] ?? '?';
                const detail = r.status === 'empty'
                    ? ' (live but empty)'
                    : ` (${r.jobCount} jobs)`;
                console.log(`  ${icon} ${ats}: ${slug}${detail}`);
            }
        }
    }

    if (hits.length === 0) {
        console.log('  ❌ No slug variant resolved on any ATS. Check the careers_url manually.');
    } else {
        const best = hits.find(h => h.status === 'live') || hits[0];
        console.log(`\nSuggested: careers_url for ${best.ats} → slug "${best.slug}"`);
    }
}

// No main() here — CLI dispatch is handled by pipeline.ts via the 'portals' command.
