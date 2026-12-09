/**
 * src/providers/workable.ts
 *
 * Workable jobs provider — reads the public markdown feed at
 * https://apply.workable.com/<slug>/jobs.md.
 *
 * Contract notes (W18):
 *   - Blank table cells are preserved, so a missing salary does not shift the
 *     posted date into the salary column.
 *   - The link in the Details column is the only source of a job URL. A slug is
 *     never fabricated from the title.
 *   - The feed has no description; the record stays incomplete rather than
 *     inventing one.
 */

import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';

const WORKABLE_RE = /^https:\/\/(?:apply|careers)\.workable\.com\/([a-z0-9-]+)/i;

/** "2 days ago", "Posted 3 days ago", "2026-11-02" or "Nov 2, 2026". */
export function parseWorkableDate(raw: string): number | undefined {
    const text = raw.trim();
    if (!text) return undefined;

    const relative = text.match(/(\d+)\s*(minute|hour|day|week|month)s?\s+ago/i);
    if (relative) {
        const amount = Number(relative[1]);
        const unit = relative[2].toLowerCase();
        const ms: Record<string, number> = {
            minute: 60_000,
            hour: 3_600_000,
            day: 86_400_000,
            week: 604_800_000,
            month: 2_592_000_000,
        };
        return Date.now() - amount * ms[unit];
    }

    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? undefined : parsed;
}

function splitRow(line: string): string[] {
    const trimmed = line.trim();
    const withoutEdges = trimmed.replace(/^\|/, '').replace(/\|$/, '');
    return withoutEdges.split('|').map((cell) => cell.trim());
}

export function parseWorkableMarkdown(markdown: string, company: string, slug: string): Job[] {
    const jobs: Job[] = [];

    for (const line of markdown.split('\n')) {
        if (!line.trim().startsWith('|')) continue;

        const cells = splitRow(line);
        const title = cells[0] ?? '';
        if (!title || /^title$/i.test(title) || /^-+$/.test(title)) continue;

        // Details column holds the only real link: [View](https://.../j/ABC123/)
        const linkMatch = line.match(/\[[^\]]*\]\(([^)]+)\)/);
        if (!linkMatch) continue;

        let url = linkMatch[1].trim().replace(/\.md$/, '');
        try {
            url = new URL(url, `https://apply.workable.com/${slug}/`).href;
        } catch {
            continue;
        }

        const department = cells[1] ?? '';
        const location = cells[2] ?? '';
        const jobType = cells[3] ?? '';
        const salary = cells[4] ?? '';
        const posted = cells[5] ?? '';

        const pathSegments = (() => {
            try {
                return new URL(url).pathname.split('/').filter(Boolean);
            } catch {
                return [];
            }
        })();

        jobs.push({
            title,
            url,
            sourceJobId: pathSegments[pathSegments.length - 1],
            company,
            location,
            locations: location ? [location] : [],
            description: '',
            jobType: jobType || undefined,
            salary: salary || undefined,
            postedAt: parseWorkableDate(posted),
            source: 'workable',
            ...(department ? { department } : {}),
        } as Job);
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
