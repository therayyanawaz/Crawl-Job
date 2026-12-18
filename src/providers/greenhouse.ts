/**
 * src/providers/greenhouse.ts
 *
 * Greenhouse jobs provider — fetches from boards-api.greenhouse.io.
 * Ported from career-ops/providers/greenhouse.mjs.
 *
 * Features:
 *   - SSRF protection: redirect: 'error', host whitelist validation
 *   - Auto-detection from careers_url board name extraction
 *   - ISODate → epoch ms normalization
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

// Greenhouse runs API hosting in two regions:
//   US — boards-api.greenhouse.io       (default, e.g. boards.greenhouse.io)
//   EU — boards-api.eu.greenhouse.io    (e.g. boards.eu.greenhouse.io)
// No other regional variants (.ca, .au, .in, etc.) exist — verified via
// DNS resolution against all plausible subdomains in June 2026.
const ALLOWED_GREENHOUSE_HOSTS = new Set([
    'boards-api.greenhouse.io',
    'boards-api.eu.greenhouse.io',
    'greenhouse.io',
]);

function assertGreenhouseUrl(url: string): void {
    const parsed = new URL(url);
    if (!ALLOWED_GREENHOUSE_HOSTS.has(parsed.hostname)) {
        throw new Error(
            `SSRF guard: greenhouse URL host "${parsed.hostname}" not in allowed set`
        );
    }
    if (parsed.protocol !== 'https:') {
        throw new Error('SSRF guard: greenhouse URL must use HTTPS');
    }
}

function parseIsoDateOrMs(raw: string | number | undefined | null): number | undefined {
    if (raw == null) return undefined;
    if (typeof raw === 'number') return raw;
    const ms = Date.parse(raw);
    return isNaN(ms) ? undefined : ms;
}

async function fetchGreenhouseJobs(
    apiUrl: string,
    company: string,
    ctx: ProviderContext
): Promise<Job[]> {
    assertGreenhouseUrl(apiUrl);

    const data = await ctx.fetchJson(apiUrl, {
        redirect: 'error', // SSRF: never follow redirects
    } as any);

    if (!Array.isArray(data?.jobs)) {
        throw new Error('Greenhouse response did not contain a jobs array');
    }

    const jobs: Job[] = [];
    const rawJobs = data.jobs;

    for (const j of rawJobs) {
        const title = j?.title;
        const absoluteUrl = j?.absolute_url;
        if (typeof title !== 'string' || !title.trim()
            || typeof absoluteUrl !== 'string' || !absoluteUrl.trim()) continue;

        // Greenhouse returns location as {name}; offices are a fallback only.
        const locationName: string | undefined = j.location?.name;
        const officeNames: string[] = Array.isArray(j.offices)
            ? j.offices.map((o: any) => o?.name).filter((n: unknown): n is string => typeof n === 'string' && n.length > 0)
            : [];
        const locations = [...new Set([locationName, ...officeNames].filter((v): v is string => Boolean(v)))];

        // `content=true` was requested, so keep the description it returned.
        const content: string | undefined = typeof j.content === 'string' ? j.content : undefined;

        jobs.push({
            title,
            url: absoluteUrl,
            applyUrl: absoluteUrl,
            sourceJobId: j.id != null ? String(j.id) : undefined,
            company: j.metadata?.company ?? company,
            location: locations.join(', '),
            locations,
            description: content ?? '',
            descriptionFormat: 'html',
            // updated_at is an update time, not a posting time. Only an explicit
            // first-published value may become postedAt.
            postedAt: parseIsoDateOrMs(j.first_published ?? j.posted_at),
            updatedAt: parseIsoDateOrMs(j.updated_at),
            source: 'greenhouse',
        });
    }

    if (rawJobs.length > 0 && jobs.length === 0) {
        throw new Error('Greenhouse response contained jobs but none had a usable title and URL');
    }

    return jobs;
}

const GREENHOUSE_API_RE = /^https:\/\/(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/;

const provider: Provider = {
    id: 'greenhouse',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        // If an explicit api URL is set, use it
        if (entry.api) {
            try {
                assertGreenhouseUrl(entry.api as string);
                return { ...entry };
            } catch {
                return null;
            }
        }

        // Auto-detect from careers_url
        const match = careersUrl.match(GREENHOUSE_API_RE);
        if (!match) return null;

        const boardName = match[1];
        const isEu = careersUrl.includes('.eu.');
        const base = isEu
            ? 'https://boards-api.eu.greenhouse.io'
            : 'https://boards-api.greenhouse.io';

        return {
            ...entry,
            api: `${base}/v1/boards/${boardName}/jobs?content=true`,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = entry.api as string;
        const company = (entry.name as string) || 'Unknown Company';

        if (!apiUrl) {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            return fetchGreenhouseJobs(detected.api as string, company, ctx);
        }

        return fetchGreenhouseJobs(apiUrl, company, ctx);
    },
};

export default provider;
