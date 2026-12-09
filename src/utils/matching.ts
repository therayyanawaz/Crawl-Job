/**
 * W21 — token-aware keyword matching.
 *
 * A plain `includes()` made "International Sales" match the keyword "intern".
 * Matching is now on word boundaries, so a keyword matches a whole token or
 * phrase and never a fragment of a longer word.
 */

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WORD_CHAR = /[a-z0-9]/i;

export function matchesKeyword(text: string, keyword: string): boolean {
    if (!text || !keyword) return false;

    const needle = keyword.trim().toLowerCase();
    if (!needle) return false;

    const haystack = text.toLowerCase();
    const escaped = escapeRegExp(needle);

    // A keyword that starts or ends with a non-word character (for example
    // "c++") must not require a word boundary on that side.
    const startBoundary = WORD_CHAR.test(needle[0]) ? '(?<![a-z0-9])' : '';
    const endBoundary = WORD_CHAR.test(needle[needle.length - 1]) ? '(?![a-z0-9])' : '';

    return new RegExp(`${startBoundary}${escaped}${endBoundary}`, 'i').test(haystack);
}

export function matchesAnyKeyword(text: string, keywords: string[] | undefined): string | null {
    for (const keyword of keywords ?? []) {
        if (matchesKeyword(text, keyword)) return keyword;
    }
    return null;
}

export type RemoteMode = 'remote' | 'hybrid' | 'onsite' | 'unknown';

/**
 * Workplace mode is parsed separately from geography: "Remote - United States
 * only" is remote AND restricted to the United States.
 */
export function parseRemoteMode(text: string): RemoteMode {
    const value = (text ?? '').toLowerCase();
    if (!value) return 'unknown';
    if (matchesKeyword(value, 'hybrid')) return 'hybrid';
    if (matchesKeyword(value, 'remote') || value.includes('work from home') || value.includes('wfh')) {
        return 'remote';
    }
    if (matchesKeyword(value, 'onsite') || value.includes('on-site') || value.includes('in office')) {
        return 'onsite';
    }
    return 'unknown';
}

/**
 * Countries/regions a posting restricts itself to, read from the location text.
 * "Remote - United States only" restricts to the United States; "Remote" alone
 * restricts nothing.
 */
const RESTRICTION_PHRASES = [
    'only',
    'only)',
    'based in',
    'must be in',
    'must reside in',
    'eligible to work in',
    'citizens only',
];

export function readLocationRestriction(text: string, knownPlaces: string[]): string | null {
    const value = (text ?? '').toLowerCase();
    if (!value) return null;

    const hasRestrictionPhrase = RESTRICTION_PHRASES.some((phrase) => value.includes(phrase));
    if (!hasRestrictionPhrase) return null;

    for (const place of knownPlaces) {
        if (matchesKeyword(value, place)) return place;
    }

    return null;
}
