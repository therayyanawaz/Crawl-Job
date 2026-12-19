/**
 * src/providers/recruitee.ts
 *
 * Recruitee jobs provider — fetches from <slug>.recruitee.com/api/offers/.
 * Ported from career-ops/providers/recruitee.mjs.
 *
 * Features:
 *   - SSRF-safe host validation (only *.recruitee.com)
 *   - Remote flag appended to location
 *   - HTTPS-only URL construction
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const RECRUITEE_RE = /^https:\/\/([a-z0-9][a-z0-9-]*)\.recruitee\.com/i;

function parsePostingUrl(value: unknown): string | undefined {
    if (typeof value !== 'string' || !/^https:\/\//i.test(value.trim())) return undefined;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.hostname.endsWith('.recruitee.com') ? url.href : undefined;
    } catch {
        return undefined;
    }
}

function parseRecruiteeResponse(data: any, company: string): Job[] {
    if (!Array.isArray(data?.offers)) {
        throw new Error('Recruitee response did not contain an offers array');
    }

    const jobs: Job[] = [];

    for (const offer of data.offers) {
        const title = offer?.title;
        if (typeof title !== 'string' || !title.trim()) continue;
        const url = parsePostingUrl(offer.careers_url) ?? parsePostingUrl(offer.url);
        if (!url) continue;

        // Location
        let location = offer.location ?? '';
        if (!location && (offer.city || offer.country)) {
            const parts: string[] = [];
            if (offer.city) parts.push(offer.city);
            if (offer.country) parts.push(offer.country);
            location = parts.join(', ');
        }
        if (offer.remote) {
            location = location ? `${location} (Remote)` : 'Remote';
        }

        const descriptionParts: string[] = [];
        if (typeof offer.description === 'string' && offer.description.trim()) {
            descriptionParts.push(offer.description);
        }
        if (typeof offer.requirements === 'string' && offer.requirements.trim()) {
            descriptionParts.push(`<h2>Requirements</h2>${offer.requirements}`);
        }

        const publication = offer.published_at;
        const postedAt = typeof publication === 'string' || typeof publication === 'number'
            ? new Date(publication).getTime()
            : NaN;

        jobs.push({
            title,
            url,
            applyUrl:
                typeof offer.careers_apply_url === 'string' && offer.careers_apply_url.startsWith('http')
                    ? offer.careers_apply_url
                    : undefined,
            sourceJobId: offer.id != null ? String(offer.id) : undefined,
            company,
            location,
            locations: location ? [location] : [],
            description: descriptionParts.join('\n'),
            descriptionFormat: 'html',
            remoteMode: offer.remote === true ? 'remote' : 'unknown',
            postedAt: Number.isFinite(postedAt) ? postedAt : undefined,
            source: 'recruitee',
        });
    }

    if (data.offers.length > 0 && jobs.length === 0) {
        throw new Error('Recruitee response contained offers but none had a usable title and posting URL');
    }
    return jobs;
}

const provider: Provider = {
    id: 'recruitee',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(RECRUITEE_RE);
        if (!match) return null;

        const slug = match[1];
        return {
            ...entry,
            api: `https://${slug}.recruitee.com/api/offers/`,
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const apiUrl = entry.api;
        const company = (entry.name as string) || 'Unknown Company';

        let url: string;
        if (apiUrl) {
            url = apiUrl as string;
        } else {
            const detected = this.detect!(entry);
            if (!detected?.api) return [];
            url = detected.api as string;
        }

        const data = await ctx.fetchJson(url);
        return parseRecruiteeResponse(data, company);
    },
};

export default provider;
