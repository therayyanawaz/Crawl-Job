/**
 * src/providers/smartrecruiters.ts
 *
 * SmartRecruiters jobs provider — fetches from api.smartrecruiters.com.
 *
 * Contract notes (W17):
 *   - The list endpoint has no description, so permitted detail refs are
 *     hydrated with a bounded concurrency and a hard cap.
 *   - The applicant-facing URL is jobs.smartrecruiters.com/<company>/<id>.
 *     `ref` is an API URL and is never used as an application link.
 *   - releasedDate is the posting time; the API `ref` is not a job page.
 *   - Pagination uses the real limit/offset/status query parameters.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const SR_PAGE_SIZE = 100;
const SR_MAX_PAGES = 50;
const SR_DETAIL_CONCURRENCY = 4;
const SR_MAX_DETAIL_FETCHES = 200;
const API_HOST = 'api.smartrecruiters.com';

const SR_CAREERS_RE = /^(?:https:\/\/)?(?:careers|jobs)\.smartrecruiters\.com\/([a-z0-9-]+)/i;

interface PostingRef {
    id: string;
    title: string;
    location: string;
    locations: string[];
    remoteMode: 'onsite' | 'hybrid' | 'remote' | 'unknown';
    postedAt?: number;
    releasedDate?: number;
    department?: string;
}

function buildLocation(j: any): { location: string; locations: string[]; remoteMode: 'remote' | 'unknown' } {
    const parts: string[] = [];
    if (j.location?.fullLocation) {
        parts.push(String(j.location.fullLocation));
    } else {
        if (j.location?.city) parts.push(String(j.location.city));
        if (j.location?.region) parts.push(String(j.location.region));
        if (j.location?.country) parts.push(String(j.location.country));
    }

    const locations = parts.filter(Boolean);
    const remote = j.location?.remote === true;

    return {
        location: remote ? (locations[0] ? `${locations[0]} (Remote)` : 'Remote') : locations.join(', '),
        locations: remote && locations.length === 0 ? ['Remote'] : locations,
        remoteMode: remote ? 'remote' : 'unknown',
    };
}

function parseDate(value: unknown): number | undefined {
    if (typeof value !== 'string' || !value) return undefined;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
}

function parseListResponse(data: any): PostingRef[] {
    const rawJobs: any[] = Array.isArray(data?.content) ? data.content : [];
    const postings: PostingRef[] = [];

    for (const j of rawJobs) {
        if (!j?.name || j.id == null) continue;
        const { location, locations, remoteMode } = buildLocation(j);
        postings.push({
            id: String(j.id),
            title: j.name,
            location,
            locations,
            remoteMode,
            postedAt: parseDate(j.releasedDate) ?? parseDate(j.postedOn),
            releasedDate: parseDate(j.releasedDate),
            department: j.department?.label,
        });
    }

    return postings;
}

function buildDescriptionFromDetail(detail: any): { description: string; format: 'text' | 'html' } {
    const sections = detail?.jobAd?.sections;
    if (!sections || typeof sections !== 'object') {
        return { description: '', format: 'html' };
    }

    const parts: string[] = [];
    for (const key of ['companyDescription', 'jobDescription', 'qualifications', 'additionalInformation']) {
        const section = sections[key];
        const text = typeof section?.text === 'string' ? section.text.trim() : '';
        if (!text) continue;
        const title = typeof section?.title === 'string' && section.title.trim() ? section.title.trim() : key;
        parts.push(`<h2>${title}</h2>\n${text}`);
    }

    return { description: parts.join('\n\n'), format: 'html' };
}

async function hydrateDetails(
    apiBase: string,
    companyIdentifier: string,
    postings: PostingRef[],
    ctx: ProviderContext
): Promise<Map<string, { description: string; format: 'text' | 'html'; applyUrl?: string }>> {
    const hydrated = new Map<string, { description: string; format: 'text' | 'html'; applyUrl?: string }>();
    const targets = postings.slice(0, SR_MAX_DETAIL_FETCHES);

    let cursor = 0;
    const workers = Array.from({ length: Math.min(SR_DETAIL_CONCURRENCY, targets.length) }, async () => {
        while (cursor < targets.length) {
            const posting = targets[cursor++];
            const detailUrl = `${apiBase}/v1/companies/${encodeURIComponent(companyIdentifier)}/postings/${encodeURIComponent(posting.id)}`;
            try {
                const detail = await ctx.fetchJson(detailUrl);
                const { description, format } = buildDescriptionFromDetail(detail);
                const applyUrl =
                    typeof detail?.applyUrl === 'string' && detail.applyUrl.startsWith('http')
                        ? detail.applyUrl
                        : undefined;
                hydrated.set(posting.id, { description, format, applyUrl });
            } catch {
                // A failed detail fetch leaves the posting without a description;
                // the ingestion boundary then refuses it instead of inventing one.
            }
        }
    });

    await Promise.all(workers);
    return hydrated;
}

const provider: Provider = {
    id: 'smartrecruiters',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(SR_CAREERS_RE);
        if (!match) return null;

        const slug = match[1];
        return {
            ...entry,
            api: `https://${API_HOST}/v1/companies/${slug}/postings?limit=${SR_PAGE_SIZE}&offset=0&status=PUBLIC`,
            smartrecruitersSlug: slug,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const company = (entry.name as string) || 'Unknown Company';

        let baseUrl: string;
        let slug = typeof entry.smartrecruitersSlug === 'string' ? entry.smartrecruitersSlug : '';

        if (typeof entry.api === 'string' && entry.api) {
            baseUrl = entry.api;
        } else {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            baseUrl = detected.api as string;
            slug = typeof detected.smartrecruitersSlug === 'string' ? detected.smartrecruitersSlug : slug;
        }

        const apiBase = `https://${API_HOST}`;
        const postings: PostingRef[] = [];
        let companyIdentifier = slug;

        for (let page = 0; page < SR_MAX_PAGES; page++) {
            const offset = page * SR_PAGE_SIZE;
            let url: URL;
            try {
                url = new URL(baseUrl);
            } catch {
                return [];
            }
            url.searchParams.set('limit', String(SR_PAGE_SIZE));
            url.searchParams.set('offset', String(offset));
            if (!url.searchParams.has('status')) url.searchParams.set('status', 'PUBLIC');

            let data: any;
            try {
                data = await ctx.fetchJson(url.toString());
            } catch {
                // A page failure stops pagination; already-collected postings stay.
                break;
            }

            const pagePostings = parseListResponse(data);
            if (pagePostings.length === 0) break;
            postings.push(...pagePostings);

            const identifier = data?.content?.[0]?.company?.identifier;
            if (typeof identifier === 'string' && identifier) companyIdentifier = identifier;

            const totalFound = typeof data?.totalFound === 'number' ? data.totalFound : undefined;
            if (totalFound !== undefined && offset + SR_PAGE_SIZE >= totalFound) break;
            if (pagePostings.length < SR_PAGE_SIZE) break;
        }

        if (postings.length === 0) return [];

        const hydrated = await hydrateDetails(apiBase, companyIdentifier, postings, ctx);

        return postings.map((posting) => {
            const detail = hydrated.get(posting.id);
            const url = `https://jobs.smartrecruiters.com/${encodeURIComponent(companyIdentifier)}/${encodeURIComponent(posting.id)}`;

            return {
                title: posting.title,
                url,
                applyUrl: detail?.applyUrl,
                sourceJobId: posting.id,
                company,
                location: posting.location,
                locations: posting.locations,
                description: detail?.description ?? '',
                descriptionFormat: detail?.format ?? 'html',
                postedAt: posting.postedAt,
                remoteMode: posting.remoteMode,
                source: 'smartrecruiters',
            } satisfies Job;
        });
    },
};

export default provider;
