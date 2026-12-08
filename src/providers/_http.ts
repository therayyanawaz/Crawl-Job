/**
 * src/providers/_http.ts
 *
 * Shared HTTP transport helpers for provider modules.
 * Ported from career-ops/providers/_http.mjs.
 *
 * W13 — provides SSRF-guarded, timeout-controlled fetch with bounded manual
 * redirects and a response-size cap. A redirect is re-validated like a new
 * request, so an allowed host cannot bounce the crawler onto a private one.
 */

import { isPrivateHost } from '../utils/livenessChecker.js';
import { redactText } from '../utils/redact.js';
import type { ProviderContext } from './_types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

export class ResponseTooLargeError extends Error {
    constructor(limit: number) {
        super(`response exceeds the ${limit} byte cap`);
        this.name = 'ResponseTooLargeError';
    }
}

/** Validates a target URL: absolute, http(s) only, public host only. */
export function validateOutboundUrl(raw: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error(`Invalid URL: ${raw}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Refusing non-HTTP(S) URL: ${parsed.protocol}`);
    }
    if (isPrivateHost(parsed.hostname)) {
        throw new Error(`SSRF guard blocked request to private network: ${parsed.hostname}`);
    }
    return parsed;
}

/** Reads at most `limit` bytes; a longer body is an error, not a truncation. */
export async function readCapped(response: Response, limit = DEFAULT_MAX_BYTES): Promise<string> {
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > limit) throw new ResponseTooLargeError(limit);
    const body = response.body;
    if (!body) return '';
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
            await reader.cancel().catch(() => {});
            throw new ResponseTooLargeError(limit);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** SSRF-safe fetch with timeout, redirect blocking, and User-Agent header. */
export async function fetchWithTimeout(
    url: string,
    opts: RequestInit & { timeoutMs?: number; maxRedirects?: number; maxBytes?: number } = {}
): Promise<Response> {
    const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        let current = validateOutboundUrl(url).toString();
        for (let hop = 0; hop <= maxRedirects; hop++) {
            const response = await fetch(current, {
                ...opts,
                redirect: 'manual',
                signal: opts.signal ?? controller.signal,
                headers: {
                    'User-Agent': DEFAULT_USER_AGENT,
                    ...((opts.headers ?? {}) as Record<string, string>),
                },
            });

            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                if (!location) throw new Error(`HTTP ${response.status} without a Location header`);
                if (hop === maxRedirects) throw new Error(`too many redirects fetching ${url}`);
                const next = validateOutboundUrl(new URL(location, current).toString());
                const previous = new URL(current);
                if (previous.protocol === 'https:' && next.protocol === 'http:') {
                    throw new Error(`refusing HTTPS downgrade redirect to ${next.toString()}`);
                }
                await response.body?.cancel().catch(() => {});
                current = next.toString();
                continue;
            }

            if (!response.ok) {
                const snippet = await readCapped(response, 4096).catch(() => '');
                throw new Error(`HTTP ${response.status} fetching ${redactText(url)}: ${redactText(snippet.slice(0, 200))}`);
            }

            return response;
        }
        throw new Error(`too many redirects fetching ${url}`);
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
    const type = response.headers.get('content-type') ?? '';
    if (!/\bjson\b/i.test(type)) {
        throw new Error(`expected a JSON response from ${url}, got "${type || 'no content-type'}"`);
    }
    return JSON.parse(await readCapped(response)) as T;
}

/** Fetch a URL and return the response as plain text. */
export async function fetchText(
    url: string,
    opts: RequestInit & { timeoutMs?: number } = {}
): Promise<string> {
    const response = await fetchWithTimeout(url, opts);
    return readCapped(response);
}

/** Create a ProviderContext with the shared HTTP helpers. */
export function makeHttpCtx(): ProviderContext {
    return {
        transport: 'http',
        fetchJson,
        fetchText,
    };
}
