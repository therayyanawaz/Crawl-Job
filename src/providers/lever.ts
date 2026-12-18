/**
 * src/providers/lever.ts
 *
 * Lever jobs provider — fetches from api.lever.co/v0/postings.
 *
 * Contract notes (W17):
 *   - The list endpoint returns full descriptions, so no per-job fetch is needed.
 *   - descriptionPlain is preferred; otherwise the HTML description and the
 *     additional list sections are kept.
 *   - hostedUrl is the applicant-facing page, applyUrl the application form.
 *   - EU boards live on api.eu.lever.co.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const LEVER_CAREERS_RE = /^https:\/\/(?:jobs|careers)(\.eu)?\.lever\.co\/([a-z0-9-]+)/i;

function buildLeverApiUrl(slug: string, region: string): string {
    return `https://api${region}.lever.co/v0/postings/${slug}?mode=json`;
}

function buildDescription(job: any): { description: string; format: 'text' | 'html' } {
    if (typeof job.descriptionPlain === 'string' && job.descriptionPlain.trim()) {
        return { description: job.descriptionPlain, format: 'text' };
    }

    if (typeof job.description === 'string' && job.description.trim()) {
        return { description: job.description, format: 'html' };
    }

    const sections: string[] = [];
    if (Array.isArray(job.lists)) {
        for (const list of job.lists) {
            const text = typeof list?.text === 'string' ? list.text : '';
            const content = typeof list?.content === 'string' ? list.content : '';
            if (text || content) sections.push(`${text}\n${content}`.trim());
        }
    }

    return { description: sections.join('\n\n'), format: 'html' };
}

const provider: Provider = {
    id: 'lever',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(LEVER_CAREERS_RE);
        if (!match) return null;

        const region = match[1] ?? '';
        const slug = match[2];
        return {
            ...entry,
            leverSlug: slug,
            api: buildLeverApiUrl(slug, region),
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = entry.api;
        if (!apiUrl) {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            return fetchLeverJobs(detected.api as string, entry.name as string, ctx);
        }
        return fetchLeverJobs(apiUrl as string, entry.name as string, ctx);
    },
};

async function fetchLeverJobs(
    apiUrl: string,
    company: string,
    ctx: ProviderContext
): Promise<Job[]> {
    const jobs = await ctx.fetchJson(apiUrl);

    if (!Array.isArray(jobs)) {
        throw new Error('Lever response was not an array of postings');
    }

    const result: Job[] = [];

    for (const j of jobs) {
        if (typeof j?.text !== 'string' || !j.text.trim()
            || typeof j?.hostedUrl !== 'string' || !j.hostedUrl.trim()) continue;

        const { description, format } = buildDescription(j);
        const categories = j.categories ?? {};
        const location = typeof categories.location === 'string' ? categories.location : '';
        const allLocations = Array.isArray(categories.allLocations)
            ? categories.allLocations.filter((v: unknown): v is string => typeof v === 'string' && v.length > 0)
            : [];

        result.push({
            title: j.text,
            url: j.hostedUrl,
            applyUrl: typeof j.applyUrl === 'string' && j.applyUrl.startsWith('http') ? j.applyUrl : undefined,
            sourceJobId: j.id != null ? String(j.id) : undefined,
            company: company || categories.team || 'Unknown Company',
            location,
            locations: [...new Set([location, ...allLocations].filter(Boolean))],
            description,
            descriptionFormat: format,
            postedAt: j.createdAt ? new Date(j.createdAt).getTime() : undefined,
            updatedAt: j.updatedAt ? new Date(j.updatedAt).getTime() : undefined,
            remoteMode: categories.workplaceType === 'remote' ? 'remote' : 'unknown',
            jobType: typeof categories.commitment === 'string' ? categories.commitment : undefined,
            source: 'lever',
        });
    }

    if (jobs.length > 0 && result.length === 0) {
        throw new Error('Lever response contained postings but none had a usable title and URL');
    }

    return result;
}

export default provider;
