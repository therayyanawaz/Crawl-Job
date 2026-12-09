/**
 * src/sources/serperApi.ts
 *
 * TIER 1 — PRIMARY SOURCE: Serper.dev API
 *
 * Replaces direct Google scraping by using Serper.dev's structured SERP API.
 */

import { log } from 'crawlee';
import type { RawJobListing, SearchQuery, SourceResult } from './types.js';
import { reservePaidRequest } from '../utils/paidAdmission.js';
import { hydrateSerpCandidates } from './serpHydration.js';

const SOURCE_NAME = 'serper_api';
const MAX_RESULTS_FALLBACK = 50;

/**
 * A SERP hit is a lead, not a vacancy. Hubs, blogs, company pages and search
 * pages carry no posting of their own, so they are not kept as candidates.
 */
export function isGenericSerpUrl(rawUrl: string): boolean {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return true;
    }

    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();

    if (/^(?:www\.)?(?:medium\.com|dev\.to|hashnode\.dev|reddit\.com|quora\.com|youtube\.com)$/.test(host)) {
        return true;
    }

    if (host.includes('linkedin.com') && /^\/(company|schools|posts)\b/.test(path)) return true;
    if (host.includes('glassdoor.') && /\/(overview|reviews|salaries)\b/.test(path)) return true;
    if (host.includes('indeed.') && /\/q-/.test(path)) return true;
    if (host.includes('naukri.com') && /^\/[a-z-]*-jobs\/?$/.test(path)) return true;

    // A bare careers home page is a hub: nothing to ingest from it.
    if (/^\/(careers?|jobs?|vacancies|openings)\/?$/.test(path)) return true;
    if (path === '' || path === '/') return true;

    return false;
}

export async function fetchSerperJobs(query: SearchQuery): Promise<SourceResult> {
    const start = Date.now();
    const allJobs: RawJobListing[] = [];
    const maxResults = query.maxResults ?? MAX_RESULTS_FALLBACK;
    const location = query.location ?? 'India';

    // Credentials come from configuration only. There is deliberately no
    // embedded/bundled fallback key: a missing key must disable the source
    // instead of silently spending somebody else's quota.
    const apiKey = (process.env.SERPER_API_KEY ?? '').trim();
    if (!apiKey) {
        log.warning('[SerperAPI] SERPER_API_KEY is not set — source disabled (no request sent)');
        return {
            source: SOURCE_NAME,
            tier: 'TIER_1',
            jobs: [],
            durationMs: Date.now() - start,
            error: 'misconfigured: SERPER_API_KEY not set',
            status: 'misconfigured',
        };
    }

    // A paid request is reserved before it is sent, and a denial means no HTTP at all.
    const admission = await reservePaidRequest('serper');
    if (!admission.ok) {
        log.warning(`[SerperAPI] Request denied by paid admission (${admission.code}): ${admission.message}`);
        return {
            source: SOURCE_NAME,
            tier: 'TIER_1',
            jobs: [],
            durationMs: Date.now() - start,
            error: `${admission.code}: ${admission.message}`,
            status: admission.code === 'budget_exceeded' ? 'rate_limited' : 'misconfigured',
        };
    }

    log.info(`[SerperAPI] Fetching Google structure for "${query.keywords}" in "${location}"`);

    try {
        const payload = {
            q: `${query.keywords} jobs in ${location}`,
            gl: 'in', // Geographic location
        };

        const response = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: {
                'X-API-KEY': apiKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(30_000),
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        }

        const data = await response.json();

        let candidatesSkipped = 0;

        // 1. If Serper returns the dedicated Google Jobs widget parsed output
        if (data.jobs && Array.isArray(data.jobs)) {
            for (const j of data.jobs) {
                const link = typeof j.link === 'string' ? j.link.trim() : '';
                if (!j.title || !link) continue;
                if (isGenericSerpUrl(link)) {
                    candidatesSkipped += 1;
                    continue;
                }

                // The widget's snippet is not a vacancy description and the
                // company is unknown unless the widget names it. Both stay
                // unknown so the record can only be stored after hydration.
                allJobs.push({
                    title: j.title,
                    company: typeof j.company === 'string' ? j.company : '',
                    location: typeof j.location === 'string' ? j.location : undefined,
                    description: '',
                    url: link,
                    source: SOURCE_NAME,
                    sourceTier: 'api',
                });
            }
        }

        // 2. Organic links are discovery candidates only: a search hit is not a
        // hydrated vacancy, so it never counts as a ready job.
        if (allJobs.length === 0 && data.organic && Array.isArray(data.organic)) {
            for (const org of data.organic) {
                const link = typeof org.link === 'string' ? org.link.trim() : '';
                if (!org.title || !link) continue;
                if (isGenericSerpUrl(link)) {
                    candidatesSkipped += 1;
                    continue;
                }

                allJobs.push({
                    title: org.title,
                    company: '',
                    location: undefined,
                    description: '',
                    url: link,
                    source: SOURCE_NAME,
                    sourceTier: 'api',
                });
            }
        }

        const candidates = allJobs.slice(0, maxResults);

        // A SERP hit is a lead. Fetch a bounded number of the pages and keep the
        // ones that publish real JobPosting data; the rest stay incomplete.
        const hydration = await hydrateSerpCandidates(candidates, { max: 10, concurrency: 3 });
        const jobs = hydration.hydrated.slice(0, maxResults);

        log.info(
            `[SerperAPI] ${candidates.length} candidate(s), ${jobs.length} hydrated, ` +
            `${hydration.failed.length} unhydrated, ${candidatesSkipped} generic page(s) skipped`
        );

        return {
            source: SOURCE_NAME,
            tier: 'TIER_1',
            jobs,
            durationMs: Date.now() - start,
            status:
                jobs.length === 0 ? 'completed_empty' : hydration.failed.length > 0 ? 'partial' : 'completed',
            error:
                hydration.failed.length > 0
                    ? `${hydration.failed.length} candidate(s) could not be hydrated (no structured job data or page load failed)`
                    : undefined,
        };

    } catch (err: any) {
        log.error(`[SerperAPI] ✗ Failed: ${err.message}`);

        // Fallback to ScraperAPI if Serper fails?
        return {
            source: SOURCE_NAME,
            tier: 'TIER_1',
            jobs: [],
            durationMs: Date.now() - start,
            error: err.message,
            status: 'failed',
        };
    }
}
