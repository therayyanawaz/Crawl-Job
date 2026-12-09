/**
 * src/providers/ibm.ts
 *
 * IBM jobs provider — fetches from IBM Elasticsearch API.
 * Ported from career-ops/providers/ibm.mjs.
 *
 * Features:
 *   - Elasticsearch-style POST queries via www-api.ibm.com
 *   - Optional country/category filtering via entry config
 *   - 600 record max cap
 *   - Work mode normalisation (location + "Remote"/"Hybrid"/"On-site")
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const PAGE_SIZE = 30;
const MAX_RECORDS = 600;
const IBM_API_URL = 'https://www-api.ibm.com/search/api/v2';

interface IbmFilter {
    field: string;
    values: string[];
}

function buildPostFilter(entry: ProviderEntry): IbmFilter[] {
    const filters: IbmFilter[] = [];
    const ibmConfig = entry.ibm as Record<string, any> | undefined;

    if (ibmConfig?.country) {
        const countries = Array.isArray(ibmConfig.country)
            ? ibmConfig.country
            : [ibmConfig.country];
        filters.push({ field: 'field_keyword_05', values: countries });
    }

    if (ibmConfig?.categories) {
        const cats = Array.isArray(ibmConfig.categories)
            ? ibmConfig.categories
            : [ibmConfig.categories];
        filters.push({ field: 'field_keyword_08', values: cats });
    }

    return filters;
}

function parseIbmResponse(data: any, company: string): Job[] {
    // Handle both flat `results` array and Elasticsearch `hits.hits` format
    let items: any[] = [];

    if (Array.isArray(data?.results)) {
        items = data.results;
    } else if (data?.hits?.hits && Array.isArray(data.hits.hits)) {
        items = data.hits.hits.map((h: any) => h._source ?? h.fields ?? h);
    }

    const jobs: Job[] = [];

    for (const item of items) {
        const title: string | undefined = item.title;
        const url: string | undefined = item.url;
        if (!title || !url) continue;

        const location = item.field_keyword_19 ?? item.location ?? '';
        const workMode = item.field_keyword_17 ?? '';

        jobs.push({
            title,
            url,
            sourceJobId: item.id != null ? String(item.id) : undefined,
            company,
            location: workMode ? `${location} (${workMode})` : location,
            locations: location ? [location] : [],
            description: typeof item.description === 'string' ? item.description : '',
            descriptionFormat: 'html',
            remoteMode: /remote/i.test(String(workMode)) ? 'remote' : 'unknown',
            postedAt: item.postedDate
                ? new Date(item.postedDate).getTime()
                : undefined,
            source: 'ibm',
        });
    }

    return jobs;
}

const SOURCE_FIELDS = [
    'title', 'url', 'postedDate', 'field_keyword_19', 'field_keyword_17',
    'field_keyword_05', 'field_keyword_08', 'field_c-field_04',
];

const provider: Provider = {
    id: 'ibm',

    detect(entry: ProviderEntry): ProviderEntry | null {
        // Explicit selection only: a company whose display name merely contains
        // "ibm" (for example "IBM Technologies India") is not IBM's job board.
        if (entry.provider === 'ibm') return { ...entry };
        return null;
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const company = (entry.name as string) || 'IBM';
        const filters = buildPostFilter(entry);
        const jobs: Job[] = [];

        for (let offset = 0; offset < MAX_RECORDS; offset += PAGE_SIZE) {
            const body: any = {
                appId: 'careers',
                scopes: ['careers2'],
                query: {
                    bool: {
                        must: [{ match_all: {} }],
                    },
                },
                filters: {
                    must: [
                        ...filters,
                        { field: 'field_c-field_04', values: ['Global'] },
                    ],
                },
                size: PAGE_SIZE,
                from: offset,
                sort: [{ _score: 'desc' }, { pageviews: 'desc' }],
                lang: 'zz',
                _source: SOURCE_FIELDS,
            };

            const data = await ctx.fetchJson(IBM_API_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    accept: 'application/json',
                },
                body: JSON.stringify(body),
            } as any);

            const parsed = parseIbmResponse(data, company);
            jobs.push(...parsed);

            if (parsed.length < PAGE_SIZE) break;
        }

        return jobs;
    },
};

export default provider;
