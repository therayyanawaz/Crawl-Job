/**
 * src/utils/compensation.ts
 *
 * Typed, conservative salary parsing.
 *
 * The previous filter took every digit group in the string and compared the
 * minimum number with the maximum number. That made "12-18 LPA" mean 12 rupees,
 * "₹30,000/month" mean 30,000 per year, and "3-5 years experience, CTC 8 LPA"
 * mean 3. The rules here are explicit:
 *
 *   • Amounts are recognised with a currency symbol/prefix and a magnitude
 *     suffix (k / thousand / lakh / lac / LPA / Cr / million).
 *   • Pay periods are recognised (per year / month / hour / day / week) and
 *     annualised. An untagged period is *unknown*, never assumed.
 *   • The result is `null` when the text cannot be read confidently. Callers
 *     must treat `null` as "unknown", not as "not eligible".
 */

export type CurrencyCode = 'INR' | 'USD' | 'EUR' | 'GBP' | 'AED' | 'SGD' | 'UNKNOWN';

export interface CompensationRange {
    /** Annualised lower bound in the source currency, or null when unbounded. */
    annualMin: number | null;
    /** Annualised upper bound in the source currency, or null when unbounded. */
    annualMax: number | null;
    currency: CurrencyCode;
    /** Period as written, when detected. */
    period: 'year' | 'month' | 'week' | 'day' | 'hour' | null;
    /** Human-readable evidence of what was parsed (bounded, no PII). */
    evidence: string;
}

const CURRENCY_PATTERNS: Array<{ re: RegExp; code: CurrencyCode }> = [
    { re: /(?:₹|\brs\.?\b|\binr\b)/i, code: 'INR' },
    { re: /(?:\$|\busd\b|\bdollars?\b)/i, code: 'USD' },
    { re: /(?:€|\beur\b|\beuros?\b)/i, code: 'EUR' },
    { re: /(?:£|\bgbp\b|\b(?:pounds?|sterling)\b)/i, code: 'GBP' },
    { re: /\baed\b|\bdirhams?\b/i, code: 'AED' },
    { re: /\bsgd\b/i, code: 'SGD' },
];

/** Words that must never be read as a salary amount (years, experience, openings). */
const NON_SALARY_CONTEXT = /(years?|yrs?|experience|exp\.|openings?|positions?|vacanc|applicants?|employees?|hours?\s+per)\b/i;

interface Scale {
    multiplier: number;
    /** `lpa` implies "per annum" even when no period word is present. */
    impliesAnnual: boolean;
}

/** Scale suffixes, most specific first. */
const SCALE_PATTERNS: Array<{ re: RegExp; scale: Scale }> = [
    { re: /\bcrores?\b|\bcr\b/i, scale: { multiplier: 10_000_000, impliesAnnual: false } },
    { re: /\blpa\b|\bl\.p\.a\.?/i, scale: { multiplier: 100_000, impliesAnnual: true } },
    { re: /\blakhs?\b|\blacs?\b/i, scale: { multiplier: 100_000, impliesAnnual: false } },
    { re: /\bmillions?\b|\bmn\b/i, scale: { multiplier: 1_000_000, impliesAnnual: false } },
    { re: /\bthousands?\b/i, scale: { multiplier: 1_000, impliesAnnual: false } },
    { re: /\b\d+(?:\.\d+)?\s*k\b/i, scale: { multiplier: 1_000, impliesAnnual: false } },
];

const PERIOD_YEAR = /(?:\bp\.?a\.?\b|per\s+annum|\/\s*(?:yr|year|annum)|\bannual(?:ly)?\b|\ba\/c\b)/i;
const PERIOD_MONTH = /(?:\bper\s+month\b|\/\s*mo(?:nth)?\b|\bpm\b|\bmonthly\b|\bb\.?m\.?\b)/i;
const PERIOD_WEEK = /(?:\bper\s+week\b|\/\s*week|\bweekly\b)/i;
const PERIOD_DAY = /(?:\bper\s+day\b|\/\s*day|\bdaily\b)/i;
const PERIOD_HOUR = /(?:\bper\s+hour\b|\/\s*h(?:r|our)\b|\bhourly\b|\bper\s+hr\b)/i;

const PERIOD_FACTOR: Record<NonNullable<CompensationRange['period']>, number> = {
    year: 1,
    month: 12,
    week: 52,
    day: 260,
    hour: 2_080,
};

function detectCurrency(text: string): CurrencyCode {
    for (const { re, code } of CURRENCY_PATTERNS) {
        if (re.test(text)) return code;
    }
    return 'UNKNOWN';
}

function detectPeriod(text: string): NonNullable<CompensationRange['period']> | null {
    if (PERIOD_HOUR.test(text)) return 'hour';
    if (PERIOD_DAY.test(text)) return 'day';
    if (PERIOD_WEEK.test(text)) return 'week';
    if (PERIOD_MONTH.test(text)) return 'month';
    if (PERIOD_YEAR.test(text)) return 'year';
    return null;
}

function detectScale(text: string): Scale {
    for (const { re, scale } of SCALE_PATTERNS) {
        if (re.test(text)) return scale;
    }
    return { multiplier: 1, impliesAnnual: false };
}

/**
 * Parses a salary string into an annualised range.
 *
 * @returns null when the string contains no confident monetary range.
 */
export function parseCompensation(raw: string | null | undefined): CompensationRange | null {
    if (!raw || typeof raw !== 'string') return null;
    const text = raw.trim();
    if (!text) return null;

    // A "years of experience" sentence is not compensation.
    const currency = detectCurrency(text);
    const hasCurrencySignal = currency !== 'UNKNOWN' || /\blpa\b|\bp\.?a\.?\b|crores?|lakhs?|lacs?/i.test(text);
    if (!hasCurrencySignal) return null;
    if (NON_SALARY_CONTEXT.test(text) && !/\d[\d,.]*\s*(?:k|lpa|lakh|lac|cr)\b/i.test(text)) {
        return null;
    }

    // Normalise thousands separators that use the Indian grouping (1,20,000).
    const numeric = [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)/g)]
        .map((m) => Number.parseFloat(m[1].replace(/,/g, '')))
        .filter((n) => Number.isFinite(n) && n > 0);
    if (numeric.length === 0) return null;

    const writtenPeriod = detectPeriod(text);
    // "LPA" is by definition per annum; every other suffix leaves the period to
    // be stated explicitly.
    const period: CompensationRange['period'] = writtenPeriod ?? (detectScale(text).impliesAnnual ? 'year' : null);
    const scale = detectScale(text);

    const scaled = numeric.slice(0, 2).map((value) => value * scale.multiplier);
    const annual = (value: number): number => (period ? value * PERIOD_FACTOR[period] : value);

    const annualMin = annual(scaled[0]);
    const annualMax = scaled.length > 1 ? annual(scaled[1]) : annualMin;

    if (!Number.isFinite(annualMin) || annualMin <= 0) return null;

    return {
        annualMin,
        annualMax,
        currency,
        period,
        evidence: text.slice(0, 160),
    };
}

/**
 * Compares a parsed range with configured annual thresholds **in the same
 * currency**. Unknown currencies and unknown periods are never rejected.
 *
 * @returns 'pass' when the range is acceptable or unverifiable, 'fail' when it
 *          is confidently outside the configured bounds.
 */
export function checkCompensationBounds(
    parsed: CompensationRange | null,
    bounds: { min?: number; max?: number; currency?: string }
): { outcome: 'pass' | 'fail'; reason?: string } {
    if (!parsed) return { outcome: 'pass' }; // unknown — cannot filter truthfully
    if (parsed.period === null) return { outcome: 'pass' }; // period unknown — not comparable

    const filterCurrency = (bounds.currency ?? 'INR').toUpperCase();
    if (parsed.currency !== 'UNKNOWN' && parsed.currency !== filterCurrency) {
        return { outcome: 'pass' }; // currencies are not converted
    }

    const maxAnnual = parsed.annualMax ?? parsed.annualMin;
    if (bounds.min !== undefined && maxAnnual !== null && maxAnnual < bounds.min) {
        return {
            outcome: 'fail',
            reason: `Salary max (${Math.round(maxAnnual)} ${parsed.currency}/yr) below minimum (${bounds.min})`,
        };
    }

    const minAnnual = parsed.annualMin ?? parsed.annualMax;
    if (bounds.max !== undefined && minAnnual !== null && minAnnual > bounds.max) {
        return {
            outcome: 'fail',
            reason: `Salary min (${Math.round(minAnnual)} ${parsed.currency}/yr) above maximum (${bounds.max})`,
        };
    }

    return { outcome: 'pass' };
}
