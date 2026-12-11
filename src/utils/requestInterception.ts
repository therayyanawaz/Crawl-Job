import { assertPublicDns, isPrivateHost } from './outboundNetwork.js';

type MinimalRoute = {
    request(): {
        url(): string;
        resourceType(): string;
    };
    abort(): unknown;
    continue(): unknown;
};

type MinimalPage = {
    route(
        url: string,
        handler: (route: MinimalRoute) => unknown
    ): Promise<unknown> | unknown;
};

const ALWAYS_BLOCK_PATTERNS = [
    'google-analytics',
    'facebook.net',
    'hotjar',
    'doubleclick',
    'googlesyndication',
    'googletagmanager',
    'linkedin.com/li/track',
    'bat.bing.com',
];

const PAID_PROXY_EXTRA_BLOCK_TYPES = new Set(['image', 'stylesheet', 'font', 'media']);

let routedPages = new WeakSet<object>();

// ─── SSRF Detection ───────────────────────────────────────────────────────────

/**
 * Checks whether a URL points to a private or reserved network address.
 * Uses the same blocklist as livenessChecker.ts (10.x, 172.16-31.x, 192.168.x,
 * 127.x, ::1, fc00::/7, fe80::/10, localhost, etc.).
 */
function urlPointsToPrivateNetwork(requestUrl: string): boolean {
    try {
        const parsed = new URL(requestUrl);
        return isPrivateHost(parsed.hostname);
    } catch {
        // Malformed URLs cannot be parsed — safe to let through,
        // Playwright will fail to navigate naturally.
        return false;
    }
}

/**
 * Validates a URL before the crawler navigates to it via Playwright.
 * Returns null if the URL is safe, or an error message string if it should be blocked.
 *
 * This is the SSRF gate used in preNavigationHook to prevent the headless browser
 * from ever opening a page on a private/internal network.
 */
export function validateUrlForNavigation(url: string): string | null {
    if (!url || typeof url !== 'string') {
        return 'URL is empty';
    }

    if (url.length > 8192) {
        return 'URL exceeds maximum length (8192 chars)';
    }

    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return 'URL is malformed and cannot be parsed';
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
        return `Unsupported protocol: ${parsed.protocol}`;
    }

    if (isPrivateHost(parsed.hostname)) {
        return `URL resolves to a private network address: ${parsed.hostname}`;
    }

    return null;
}

export function shouldBlockRequest(
    requestUrl: string,
    resourceType: string,
    hasPaidProxy: boolean
): boolean {
    // SSRF guard: block any sub-resource request to private/internal networks.
    // If a compromised page tries to load an image/script/font from an internal
    // service, this catches it at the Playwright route level.
    if (urlPointsToPrivateNetwork(requestUrl)) {
        return true;
    }

    if (ALWAYS_BLOCK_PATTERNS.some((pattern) => requestUrl.includes(pattern))) {
        return true;
    }

    if (hasPaidProxy && PAID_PROXY_EXTRA_BLOCK_TYPES.has(resourceType)) {
        return true;
    }

    return false;
}

export async function ensureRequestInterception(
    page: MinimalPage,
    hasPaidProxy: boolean,
    assertDestination = assertPublicDns
): Promise<boolean> {
    const key = page as unknown as object;

    if (routedPages.has(key)) {
        return false;
    }

    routedPages.add(key);

    try {
        await page.route('**/*', async (route: MinimalRoute) => {
            const requestUrl = route.request().url();
            const resourceType = route.request().resourceType();

            if (shouldBlockRequest(requestUrl, resourceType, hasPaidProxy)) {
                return route.abort();
            }

            try {
                await assertDestination(requestUrl);
            } catch {
                return route.abort();
            }
            return route.continue();
        });

        return true;
    } catch (err) {
        routedPages.delete(key);
        throw err;
    }
}

export function __resetRequestInterceptionForTests(): void {
    routedPages = new WeakSet<object>();
}
