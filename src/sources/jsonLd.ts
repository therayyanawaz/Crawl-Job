/**
 * W19 — structured job data from page JSON-LD.
 *
 * One parser for every page that publishes schema.org JobPosting data, so the
 * SERP sources and the hydration step read the same shapes: a single object, an
 * array, or an @graph list. Facts that are absent stay absent; a boolean
 * `directApply` is never turned into a URL.
 */

import type { RawJobListing } from './types.js';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function typeMatches(node: JsonObject, type: string): boolean {
    const types = asArray(node['@type'] as unknown);
    return types.some((value) => typeof value === 'string' && value.toLowerCase() === type.toLowerCase());
}

/**
 * Flattens a JSON-LD document into its nodes. `@graph` is followed recursively
 * because Google and many job pages nest a second level of graph entries.
 */
export function flattenJsonLd(doc: unknown, depth = 0): JsonObject[] {
    if (depth > 5) return [];

    if (Array.isArray(doc)) {
        return doc.flatMap((item) => flattenJsonLd(item, depth + 1));
    }

    if (!isObject(doc)) return [];

    const nodes: JsonObject[] = [doc];
    if (doc['@graph'] !== undefined) {
        nodes.push(...flattenJsonLd(doc['@graph'], depth + 1));
    }

    return nodes;
}

/** Every JobPosting node in the document, in document order. */
export function findJobPostings(doc: unknown): JsonObject[] {
    return flattenJsonLd(doc).filter((node) => typeMatches(node, 'JobPosting'));
}

/** Browser-safe parse of the script contents; returns [] for invalid JSON. */
export function parseJsonLdScripts(scripts: string[]): JsonObject[] {
    const postings: JsonObject[] = [];

    for (const script of scripts) {
        const raw = script.trim();
        if (!raw) continue;
        try {
            postings.push(...findJobPostings(JSON.parse(raw)));
        } catch {
            // A page with invalid structured data simply contributes nothing.
        }
    }

    return postings;
}

export function readHttpUrl(value: unknown): string | null {
    const candidate = text(value);
    if (!candidate) return null;
    try {
        const url = new URL(candidate);
        if ((url.protocol === 'https:' || url.protocol === 'http:') && url.hostname) {
            return url.href;
        }
    } catch {
        return null;
    }
    return null;
}

function readPlaceName(place: unknown): string | null {
    if (typeof place === 'string') return text(place) || null;
    if (!isObject(place)) return null;

    const address = isObject(place.address) ? place.address : null;
    const parts: string[] = [];

    const locality = address ? text(address.addressLocality) : '';
    const region = address ? text(address.addressRegion) : '';
    const countryRaw = address ? address.addressCountry : place.addressCountry;
    const country = isObject(countryRaw) ? text(countryRaw.name) : text(countryRaw);

    if (locality) parts.push(locality);
    if (region) parts.push(region);
    if (country) parts.push(country);

    if (parts.length > 0) return parts.join(', ');
    return text(place.name) || null;
}

export function readLocations(node: JsonObject): string[] {
    const places = [
        ...asArray(node.jobLocation as unknown),
        ...asArray(node.applicantLocationRequirements as unknown),
    ];

    const names = places.map(readPlaceName).filter((value): value is string => Boolean(value));
    return [...new Set(names)];
}

const PERIOD_MAP: Record<string, 'year' | 'month' | 'week' | 'day' | 'hour'> = {
    year: 'year',
    monthly: 'month',
    'per year': 'year',
    month: 'month',
    week: 'week',
    day: 'day',
    hour: 'hour',
};

export function readCompensation(node: JsonObject): {
    annualMin: number | null;
    annualMax: number | null;
    currency: string | null;
    period: 'year' | 'month' | 'week' | 'day' | 'hour' | 'unknown';
    evidence: string | null;
} | null {
    const base = node.baseSalary;
    if (!isObject(base)) return null;

    const value = isObject(base.value) ? base.value : null;
    const numbers: number[] = [];
    const push = (raw: unknown) => {
        const parsed = typeof raw === 'number' ? raw : Number.parseFloat(text(raw));
        if (Number.isFinite(parsed) && parsed >= 0) numbers.push(parsed);
    };

    if (typeof base.value === 'number') push(base.value);
    if (value) {
        push(value.value);
        push(value.minValue);
        push(value.maxValue);
    }

    if (numbers.length === 0) return null;

    const currencyRaw = text(base.currency) || (value ? text(value.currency) : '');
    const currency = /^[A-Za-z]{3}$/.test(currencyRaw) ? currencyRaw.toUpperCase() : null;

    const unitRaw = (value ? text(value.unitText) : text(base.unitText)).toLowerCase();
    const unit = PERIOD_MAP[unitRaw] ?? null;

    const multiplier = unit === 'year' ? 1 : unit === 'month' ? 12 : unit === 'week' ? 52 : unit === 'day' ? 260 : unit === 'hour' ? 2080 : 0;
    const annual = multiplier > 0;
    const min = Math.min(...numbers);
    const max = Math.max(...numbers);

    return {
        annualMin: annual ? Math.round(min * multiplier) : null,
        annualMax: annual ? Math.round(max * multiplier) : null,
        currency,
        period: annual ? 'year' : 'unknown',
        evidence: `${currency ?? 'currency unknown'} ${min}-${max}${unitRaw ? ` per ${unitRaw}` : ''}`,
    };
}

const EMPLOYMENT_TYPE_MAP: Record<string, string> = {
    FULL_TIME: 'Full-time',
    PART_TIME: 'Part-time',
    CONTRACTOR: 'Contract',
    TEMPORARY: 'Temporary',
    INTERN: 'Internship',
    VOLUNTEER: 'Volunteer',
    PER_DIEM: 'Per diem',
    OTHER: 'Other',
};

export function readEmploymentType(node: JsonObject): string | undefined {
    const types = asArray(node.employmentType as unknown)
        .map((value) => text(value))
        .filter(Boolean)
        .map((value) => EMPLOYMENT_TYPE_MAP[value.toUpperCase()] ?? value);

    return types.length > 0 ? [...new Set(types)].join(', ') : undefined;
}

export function readSourceJobId(node: JsonObject): string | undefined {
    const identifier = node.identifier;
    if (typeof identifier === 'string') return text(identifier) || undefined;
    if (isObject(identifier)) {
        const value = text(identifier.value) || text(identifier.name);
        return value || undefined;
    }
    return undefined;
}

export interface JobPostingParseOptions {
    source: string;
    descriptionFormat?: 'text' | 'html';
}

/**
 * Converts one JobPosting node into a pipeline record. Returns null when the
 * node has no title or no absolute http(s) URL — a posting without a real link
 * cannot be followed, so it is not invented.
 */
export function jobPostingToRawListing(
    node: JsonObject,
    options: JobPostingParseOptions
): RawJobListing | null {
    const title = text(node.title);
    const url = readHttpUrl(node.url);
    if (!title || !url) return null;

    const organization = Array.isArray(node.hiringOrganization)
        ? node.hiringOrganization[0]
        : node.hiringOrganization;
    const company = isObject(organization) ? text(organization.name) : '';

    const description = typeof node.description === 'string' ? node.description : '';
    const locations = readLocations(node);
    const remote =
        text(node.jobLocationType).toUpperCase() === 'TELECOMMUTE' ||
        node.applicantLocationRequirements !== undefined;
    const compensation = readCompensation(node);

    const salary =
        compensation && (compensation.annualMin != null || compensation.annualMax != null)
            ? `${compensation.currency ?? ''} ${
                  compensation.annualMin ?? compensation.annualMax
              }${compensation.annualMax != null && compensation.annualMin != null ? `-${compensation.annualMax}` : '+'}/yr`.trim()
            : undefined;

    return {
        title,
        company,
        location: locations[0],
        locations,
        description,
        descriptionFormat: options.descriptionFormat ?? 'html',
        url,
        // `directApply` is a boolean in schema.org and is never a URL. The only
        // application link here is the posting URL itself.
        salary,
        jobType: readEmploymentType(node),
        postedDate: text(node.datePosted) || undefined,
        source: options.source,
        platformJobId: readSourceJobId(node),
        remoteMode: remote ? 'remote' : 'unknown',
        compensation: compensation ?? undefined,
    };
}
