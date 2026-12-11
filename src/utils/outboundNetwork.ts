import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { Agent } from 'undici';

const PRIVATE_HOST_PATTERNS: RegExp[] = [
    // IPv4 private ranges
    /^127\./,
    /^10\./,
    /^172\.(1[6-9]|2\d|3[01])\./,
    /^192\.168\./,
    /^0\./,
    /^169\.254\./,
    // IPv6
    /^::$/,
    /^::1$/,
    /^fc00:/i,
    /^fe80:/i,
    // Hostnames
    /^localhost$/i,
    /^localhost\.localdomain$/i,
    /^internal$/i,
];

/**
 * Normalizes a hostname by stripping IPv6 brackets, FQDN trailing dots, and
 * lowercasing. Handles IPv4-mapped IPv6 addresses (RFC 4291).
 */
function normalizeHost(host: string): string {
    let h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();

    // Handle IPv4-mapped IPv6: ::ffff:1.2.3.4 → 1.2.3.4
    const mappedMatch = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mappedMatch) {
        h = mappedMatch[1];
    }

    return h;
}

/**
 * Returns true if the hostname points to a private, loopback, or reserved network.
 * This prevents SSRF attacks where a manipulated URL redirects the scraper
 * to internal services (e.g., 169.254.169.254 for cloud metadata).
 */
export function isPrivateHost(hostname: string): boolean {
    const normalized = normalizeHost(hostname);
    if (!normalized || PRIVATE_HOST_PATTERNS.some(pattern => pattern.test(normalized))) return true;
    if (/\.(localhost|local|internal|home\.arpa)$/.test(normalized)) return true;
    if (isIP(normalized) === 6) return !/^[23]/.test(normalized) || /^(2001:(db8|0):|2002:|3fff:)/.test(normalized);
    if (isIP(normalized) !== 4) return false;
    const [a, b] = normalized.split('.').map(Number);
    return a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && (b === 18 || b === 19)) ||
        /^(192\.(0\.0|0\.2)|198\.51\.100|203\.0\.113)\./.test(normalized);
}


const publicDispatcher = new Agent({
    connect: {
        lookup(hostname, options, callback) {
            const done = callback as (error: NodeJS.ErrnoException | null, addresses?: unknown, family?: number) => void;
            lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
                if (error) return done(error);
                if (!addresses.length || addresses.some(({ address }) => isPrivateHost(address))) {
                    return done(new Error('Outbound DNS resolved to a non-public address'));
                }
                if (options.all) return done(null, addresses);
                return done(null, addresses[0].address, addresses[0].family);
            });
        },
    },
});

export function validatePublicUrl(raw: string): URL {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Outbound URL must use HTTP(S) without credentials');
    }
    if (isPrivateHost(url.hostname)) throw new Error('SSRF guard blocked request to private network');
    return url;
}

export async function assertPublicDns(raw: string): Promise<void> {
    const { hostname } = validatePublicUrl(raw);
    const host = hostname.replace(/^\[|\]$/g, '');
    if (isIP(host)) return;
    const { lookup: resolve } = await import('node:dns/promises');
    const addresses = await resolve(host, { all: true });
    if (!addresses.length || addresses.some(({ address }) => isPrivateHost(address))) {
        throw new Error('Outbound DNS resolved to a non-public address');
    }
}

export function publicFetch(url: string, options: RequestInit): Promise<Response> {
    const init = { ...options, redirect: 'manual' as const, dispatcher: publicDispatcher };
    return fetch(validatePublicUrl(url).href, init);
}
