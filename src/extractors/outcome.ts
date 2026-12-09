/**
 * W20 — a page outcome is data, not a log line.
 *
 * A browser extractor must say whether it found real content, a genuinely
 * empty result set, a block page, or a layout it no longer understands. An
 * empty array alone cannot distinguish those cases, so every extractor returns
 * one of these outcomes and the router records it.
 */

export type PageOutcomeKind =
    | 'completed' // real content was extracted
    | 'completed_empty' // the page is a real result page with zero results
    | 'partial' // some records were extracted, some were skipped
    | 'blocked' // challenge, access denial or login wall
    | 'drift' // the expected structure is gone (layout change)
    | 'navigation'; // the page did not load as expected

export interface PageEvidence {
    title: string;
    bodySnippet: string;
    status?: number;
    followedUrl?: string;
}

export interface PageCounts {
    cards: number;
    enqueued: number;
    extracted: number;
    skipped: number;
}

export interface PageOutcome<T = Record<string, unknown>> {
    kind: PageOutcomeKind;
    source: string;
    pageType: 'hub' | 'detail';
    url: string;
    reason?: string;
    evidence: PageEvidence;
    /** Complete records. A record is only here when its required fields exist. */
    items: T[];
    counts: PageCounts;
    /** How the values were read: structured data or selectors. */
    extraction?: 'json-ld' | 'selectors' | 'model';
    capReached: boolean;
    checkedAt: string;
}

export type DetailOutcome = PageOutcome<Record<string, unknown>>;
export type HubOutcome = PageOutcome<never>;

/** Patterns that mean the site refused the request, not that it was empty. */
const BLOCK_PATTERNS: Array<{ re: RegExp; reason: string }> = [
    { re: /\bcaptcha\b/i, reason: 'CAPTCHA challenge' },
    { re: /unusual (?:traffic|activity)/i, reason: 'unusual traffic warning' },
    { re: /are you a robot|verify (?:that )?you are (?:a )?human/i, reason: 'human verification challenge' },
    { re: /access denied|request blocked|403 forbidden/i, reason: 'access denied' },
    { re: /authwall|sign in to (?:continue|linkedin)|linkedin login/i, reason: 'login wall' },
    { re: /just a moment|checking your browser|cloudflare/i, reason: 'challenge page' },
    { re: /too many requests|rate limit/i, reason: 'rate limited' },
];

const EMPTY_PATTERNS = [
    /\bno (?:jobs|results|matches|openings)\b/i,
    /\b0 (?:jobs|results|matches)\b/i,
    /no matching (?:jobs|roles|positions)/i,
    /didn'?t find any|did not find any/i,
    /try (?:a )?different (?:search|keyword)/i,
    /no longer (?:available|accepting)/i
];

const ERROR_PATTERNS = [
    /something went wrong/i,
    /page not found|\b404\b/i,
    /temporarily unavailable|under maintenance/i,
    /an error (?:has )?occurred/i
];

export interface PageSignals {
    blocked: string | null;
    empty: boolean;
    error: string | null;
}

/**
 * Classifies the page from its title and visible text. A block wins over an
 * empty state: an "access denied" page must never be read as "zero jobs".
 */
export function classifyPageSignals(evidence: PageEvidence): PageSignals {
    const text = `${evidence.title}\n${evidence.bodySnippet}`;

    const blocked = BLOCK_PATTERNS.find((pattern) => pattern.re.test(text));
    if (blocked) {
        return { blocked: blocked.reason, empty: false, error: null };
    }

    const error = ERROR_PATTERNS.find((pattern) => pattern.test(text));

    return {
        blocked: null,
        empty: EMPTY_PATTERNS.some((pattern) => pattern.test(text)),
        error: error ? (error.exec(text)?.[0] ?? 'page error') : null
    };
}

export function emptyCounts(): PageCounts {
    return { cards: 0, enqueued: 0, extracted: 0, skipped: 0 };
}

/** A complete, storable record was read from the page. */
export function completedDetail(
    source: string,
    url: string,
    item: Record<string, unknown>,
    evidence: PageEvidence,
    extraction: 'json-ld' | 'selectors' = 'selectors'
): DetailOutcome {
    return {
        kind: 'completed',
        source,
        pageType: 'detail',
        url,
        evidence,
        items: [item],
        counts: { cards: 1, enqueued: 0, extracted: 1, skipped: 0 },
        extraction,
        capReached: false,
        checkedAt: new Date().toISOString()
    };
}

/** The page did not yield a record. The reason is always explicit. */
export function failedDetail(
    source: string,
    url: string,
    evidence: PageEvidence,
    kind: Exclude<PageOutcomeKind, 'completed'>,
    reason: string
): DetailOutcome {
    return {
        kind,
        source,
        pageType: 'detail',
        url,
        reason,
        evidence,
        items: [],
        counts: { cards: 0, enqueued: 0, extracted: 0, skipped: 1 },
        capReached: false,
        checkedAt: new Date().toISOString()
    };
}

/** A hub page either yielded links, was genuinely empty, or failed. */
export function hubOutcome(
    source: string,
    url: string,
    evidence: PageEvidence,
    kind: PageOutcomeKind,
    options: { reason?: string; counts?: Partial<PageCounts>; capReached?: boolean } = {}
): HubOutcome {
    return {
        kind,
        source,
        pageType: 'hub',
        url,
        reason: options.reason,
        evidence,
        items: [],
        counts: { ...emptyCounts(), ...options.counts },
        capReached: options.capReached ?? false,
        checkedAt: new Date().toISOString()
    };
}

/** True when the page carries a recognized block or challenge marker. */
export function isBlockedPage(evidence: PageEvidence): boolean {
    return classifyPageSignals(evidence).blocked !== null;
}

/**
 * Reads the evidence an outcome needs. Every call is guarded, so a page that is
 * already closed cannot throw away the reason the page failed.
 */
export async function readEvidence(
    page: { title(): Promise<string>; innerText(selector: string): Promise<string> },
    followedUrl?: string
): Promise<PageEvidence> {
    const title = await page.title().catch(() => '');
    const body = await page.innerText('body').catch(() => '');

    return {
        title: title.trim().slice(0, 200),
        bodySnippet: body.trim().slice(0, 400),
        followedUrl
    };
}
