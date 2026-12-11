import { load } from 'cheerio';

/**
 * W27 — ground model output in the page that produced it.
 *
 * An extraction is a claim about a specific page. A job record whose title
 * never appears in that page is not a smaller truth, it is an unverifiable
 * one; the same holds for an evaluation that quotes a job description it was
 * not shown. Both are checked here against the source text, and callers drop
 * or flag what cannot be found.
 */

export interface JobLike {
    title?: string | null;
    company?: string | null;
    url?: string | null;
    /** Crawl-Job's own field name for a record's link. */
    applyLink?: string | null;
}

export interface GroundingRejection<T> {
    record: T;
    reason: string;
}

export interface GroundingReport<T> {
    accepted: T[];
    rejected: Array<GroundingRejection<T>>;
    checked: number;
}

/** Lowercase, punctuation-insensitive, whitespace-collapsed comparison form. */
export function normalizeForMatch(text: string): string {
    return (text || '')
        .toLowerCase()
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Visible text of an HTML page, normalized once for many comparisons. */
export function pageCorpus(html: string): string {
    return normalizeForMatch(html);
}

function containsPhrase(corpus: string, phrase: string | null | undefined, minChars = 4): boolean {
    const needle = normalizeForMatch(phrase ?? '');
    if (needle.length < minChars) return false;
    return corpus.includes(needle);
}

/**
 * A record is grounded when its title is present in the page, or when the
 * page links to the record's own URL and the company is named. Everything
 * else is rejected with the specific reason, never silently repaired.
 */
export function isGroundedRecord(
    record: JobLike,
    corpus: string,
    pageUrl: string,
): { grounded: boolean; reason: string } {
    const title = (record.title ?? '').trim();
    if (!title) return { grounded: false, reason: 'missing title' };
    if (containsPhrase(corpus, title)) return { grounded: true, reason: 'title found in page' };

    const url = (record.url ?? record.applyLink ?? '').trim();
    const company = (record.company ?? '').trim();
    // A link that appears verbatim in the page, alongside the company name, is
    // evidence that the posting exists even when the model paraphrased the title.
    if (url && containsPhrase(corpus, url, 8) && containsPhrase(corpus, company, 2)) {
        return { grounded: true, reason: 'record url found in the page' };
    }

    return { grounded: false, reason: 'title not found in the crawled page' };
}

function safeApplicationUrl(raw: string | null | undefined, base: string): string | null {
    if (!raw) return null;
    try {
        const url = new URL(raw, base);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* malformed URL */ }
    return null;
}

export function groundExtraction<T extends JobLike>(
    records: T[],
    opts: { html: string; pageUrl: string },
): GroundingReport<T> {
    const corpus = pageCorpus(opts.html);
    const $ = load(opts.html);
    const observedLinks = new Set($('a[href]').toArray().map(element => safeApplicationUrl($(element).attr('href'), opts.pageUrl)));
    const accepted: T[] = [];
    const rejected: Array<GroundingRejection<T>> = [];
    for (const record of records) {
        const verdict = isGroundedRecord(record, corpus, opts.pageUrl);
        if (verdict.grounded) {
            const link = safeApplicationUrl(record.applyLink, opts.pageUrl);
            const verified = link && observedLinks.has(link) ? link : safeApplicationUrl(opts.pageUrl, opts.pageUrl);
            accepted.push(record.applyLink === undefined ? record : { ...record, applyLink: verified ?? '' });
        }
        else rejected.push({ record, reason: verdict.reason });
    }
    return { accepted, rejected, checked: records.length };
}

export interface EvaluationAudit {
    quotes: number;
    supported: number;
    unsupported: string[];
    /** True when the evaluation cites text and every citation is fabricated. */
    fabricated: boolean;
}

/**
 * Quoted fragments in an evaluation are treated as evidence. A quote that
 * does not occur in the job description is reported; when all citations are
 * absent the evaluation is treated as fabricated rather than merely loose.
 */
export function auditEvaluationGrounding(evaluationText: string, jobDescription: string): EvaluationAudit {
    const corpus = normalizeForMatch(jobDescription);
    const quotes = [...(evaluationText || '').matchAll(/[\"'\u201c\u201d]([^\"'\u201c\u201d]{12,300})[\"'\u201c\u201d]/g)]
        .map((m) => m[1].trim());
    const unsupported: string[] = [];
    let supported = 0;
    for (const quote of quotes) {
        const needle = normalizeForMatch(quote);
        if (needle.length > 0 && corpus.includes(needle)) supported++;
        else unsupported.push(quote);
    }
    return {
        quotes: quotes.length,
        supported,
        unsupported,
        fabricated: quotes.length > 0 && supported === 0,
    };
}
