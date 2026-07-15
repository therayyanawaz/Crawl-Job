/**
 * src/providers/_types.ts
 *
 * Provider plugin contract types.
 * Ported from career-ops/providers/_types.js.
 *
 * Every provider module must export a default object conforming to Provider.
 */

/** Standardized job listing output. */
export interface Job {
    title: string;
    url: string;
    company?: string;
    location?: string;
    description?: string;
    postedAt?: number; // epoch ms
    salary?: string;
    jobType?: string;
    experience?: string;
    source: string;
}

/** Context passed to every provider.fetch() call. */
export interface ProviderContext {
    transport: 'http';
    fetchJson: (url: string, opts?: RequestInit & { timeoutMs?: number }) => Promise<any>;
    fetchText: (url: string, opts?: RequestInit & { timeoutMs?: number }) => Promise<string>;
}

/** Single provider contract. */
export interface Provider {
    /** Unique provider identifier (e.g. 'greenhouse', 'lever'). */
    id: string;
    /** Fetch jobs for a given company/portal entry. */
    fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]>;
    /** Optional: auto-detect if this provider can handle the entry. */
    detect?(entry: ProviderEntry): ProviderEntry | null;
}

/** A company/portal entry to crawl. */
export interface ProviderEntry {
    name: string;
    careers_url?: string;
    api?: string;
    provider?: string;
    /** Provider-specific config. */
    [key: string]: unknown;
}
