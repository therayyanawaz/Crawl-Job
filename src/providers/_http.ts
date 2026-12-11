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

import { publicFetch, validatePublicUrl } from '../utils/outboundNetwork.js';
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
    return validatePublicUrl(raw);
}

/** Reads at most `limit` bytes; a longer body is an error, not a truncation. */
export async function readCapped(response: Response, limit = DEFAULT_MAX_BYTES): Promise<string> {
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > limit) {
        await response.body?.cancel().catch(() => {});
        throw new ResponseTooLargeError(limit);
    }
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
    opts: RequestInit & { timeoutMs?: number; maxRedirects?: number; allowHttpErrors?: boolean } = {}
): Promise<Response> {
    const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;

    let current = validateOutboundUrl(url).toString();
    const headers = new Headers(opts.headers);
    if (!headers.has('User-Agent')) headers.set('User-Agent', DEFAULT_USER_AGENT);
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const response = await publicFetch(current, {
            ...opts,
            redirect: 'manual',
            signal,
            headers,
        });

        if ([301, 302, 303, 307, 308].includes(response.status)) {
            if (opts.redirect === 'manual') return response;
            if (opts.redirect === 'error') {
                await response.body?.cancel();
                throw new Error('Provider refused a redirect');
            }
            const location = response.headers.get('location');
            await response.body?.cancel().catch(() => {});
            if (!location) throw new Error(`HTTP ${response.status} without a Location header`);
            if (hop === maxRedirects) throw new Error('too many redirects');
            const next = validateOutboundUrl(new URL(location, current).toString());
            const previous = new URL(current);
            if (previous.protocol === 'https:' && next.protocol === 'http:') {
                throw new Error(`refusing HTTPS downgrade redirect to ${next.toString()}`);
            }
            if (previous.origin !== next.origin) {
                if (opts.body || !['GET', 'HEAD'].includes((opts.method ?? 'GET').toUpperCase())) {
                    throw new Error('Refusing to redirect a write across origins');
                }
                for (const name of [...headers.keys()]) {
                    if (!['accept', 'accept-language', 'user-agent'].includes(name)) headers.delete(name);
                }
            }
            current = next.toString();
            continue;
        }

        if (!response.ok && !opts.allowHttpErrors) {
            const snippet = await readCapped(response, 4096).catch(() => '');
            throw new Error(`HTTP ${response.status} fetching ${redactText(url)}: ${redactText(snippet.slice(0, 200))}`);
        }

        return response;
    }
    throw new Error('too many redirects');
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
