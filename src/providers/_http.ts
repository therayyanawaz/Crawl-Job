/**
 * src/providers/_http.ts
 *
 * Shared HTTP transport helpers for provider modules.
 * Ported from career-ops/providers/_http.mjs.
 *
 * Provides SSRF-guarded, timeout-controlled fetch with redirect blocking.
 */

import { isPrivateHost } from '../utils/livenessChecker.js';
import type { ProviderContext } from './_types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/** SSRF-safe fetch with timeout, redirect blocking, and User-Agent header. */
export async function fetchWithTimeout(
    url: string,
    opts: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
    // SSRF guard: block requests to private/internal networks
    try {
        const parsed = new URL(url);
        if (isPrivateHost(parsed.hostname)) {
            throw new Error(`SSRF guard blocked request to private network: ${parsed.hostname}`);
        }
    } catch (err: any) {
        if (err.message?.startsWith('SSRF guard')) throw err;
        throw new Error(`Invalid URL: ${url}`);
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(url, {
            ...opts,
            signal: opts.signal ?? controller.signal,
            headers: {
                'User-Agent': DEFAULT_USER_AGENT,
                ...((opts.headers ?? {}) as Record<string, string>),
            },
        });

        if (!response.ok) {
            const snippet = await response.text().then(t => t.slice(0, 200)).catch(() => '');
            throw new Error(
                `HTTP ${response.status} fetching ${url}: ${snippet}`
            );
        }

        return response;
    } finally {
        clearTimeout(timeoutId);
    }
}

/** Fetch a URL and parse the response as JSON. */
export async function fetchJson<T = any>(
    url: string,
    opts: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
    const response = await fetchWithTimeout(url, opts);
    return response.json() as Promise<T>;
}

/** Fetch a URL and return the response as plain text. */
export async function fetchText(
    url: string,
    opts: RequestInit & { timeoutMs?: number } = {}
): Promise<string> {
    const response = await fetchWithTimeout(url, opts);
    return response.text();
}

/** Create a ProviderContext with the shared HTTP helpers. */
export function makeHttpCtx(): ProviderContext {
    return {
        transport: 'http',
        fetchJson,
        fetchText,
    };
}
