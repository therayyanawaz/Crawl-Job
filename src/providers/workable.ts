/**
 * src/providers/workable.ts
 *
 * Workable jobs provider — scrapes public markdown feed.
 * Ported from career-ops/providers/workable.mjs.
 *
 * Workable's JSON API requires authentication, but the markdown feed at
 * https://apply.workable.com/<slug>/jobs.md is publicly accessible.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const WORKABLE_RE = /^https:\/\/(?:apply|careers)\.workable\.com\/([a-z0-9-]+)/i;

function parseWorkableMarkdown(markdown: string, company: string, slug: string): Job[] {
    const jobs: Job[] = [];
    const lines = markdown.split('\n');
    let seenHeader = false;

    for (const line of lines) {
        if (!line.trim().startsWith('|') || !line.includes('[View]')) continue;

        const cells = line.split('|').map(c => c.trim()).filter(Boolean);

        // Expected columns: Title, Department, Location, Type, Salary, Posted, Details
        // Details column contains [View] link
        const title = cells[0] ?? '';
        const location = cells[2] ?? '';
        const details = cells[6] ?? '';

        if (!title || title === 'Title') {
            seenHeader = true;
            continue;
        }

        // Extract URL from [View](...) markdown link in Details column
        let url = '';
        const linkMatch = details.match(/\[([^\]]*)\]\(([^)]+)\)/);
        if (linkMatch) {
            url = linkMatch[2].replace(/\.md$/, '');
            try {
                const parsed = new URL(url);
                if (parsed.hostname !== 'apply.workable.com') {
                    url = `https://apply.workable.com/${slug}/${linkMatch[1]}`;
                }
            } catch {
                url = `https://apply.workable.com/${slug}/${title.toLowerCase().replace(/\s+/g, '-')}`;
            }
        }

        jobs.push({
            title,
            url: url || `https://apply.workable.com/${slug}/`,
            company,
            location,
            source: 'workable',
        });
    }

    return jobs;
}

const provider: Provider = {
    id: 'workable',

    detect(entry: ProviderEntry): ProviderEntry | null {
        const careersUrl = entry.careers_url;
        if (!careersUrl) return null;

        const match = careersUrl.match(WORKABLE_RE);
        if (!match) return null;

        return {
            ...entry,
            workableSlug: match[1],
        };
    },

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const slug = entry.workableSlug as string;
        const company = (entry.name as string) || 'Unknown Company';

        if (!slug) return [];

        const feedUrl = `https://apply.workable.com/${slug}/jobs.md`;
        const markdown = await ctx.fetchText(feedUrl);

        return parseWorkableMarkdown(markdown, company, slug);
    },
};

export default provider;
