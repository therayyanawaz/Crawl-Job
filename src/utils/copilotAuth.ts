/**
 * GitHub Copilot token exchange.
 *
 * Copilot does not accept a plain GitHub token as a bearer token for chat.
 * Every client that supports Copilot (Hermes Agent labs plugin, OpenCode, LiteLLM, Bifrost) first
 * exchanges the GitHub token for a short-lived Copilot token:
 *
 *   GET https://api.github.com/copilot_internal/v2/token
 *
 * This is an undocumented internal endpoint, not a public GitHub API; the
 * request shape above is copied from those clients. The exchanged token is
 * kept in memory only, refreshed before expiry, and never written to .env.
 */

export const COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';
const REFRESH_SKEW_MS = 60_000;

interface CopilotTokenCache {
    token: string;
    expiresAt: number;
    sourceKey: string;
}

let cache: CopilotTokenCache | null = null;

export function resetCopilotTokenCache(): void {
    cache = null;
}

/** True when the token came from exchange and is still fresh. */
export function hasFreshCopilotToken(sourceKey: string): boolean {
    return cache !== null
        && cache.sourceKey === sourceKey
        && cache.expiresAt - Date.now() > REFRESH_SKEW_MS;
}

/**
 * Returns a Copilot-scoped bearer token for the given GitHub token.
 * Falls back to the GitHub token itself when exchange fails, so accounts
 * whose Copilot endpoint accepts a raw OAuth token keep working.
 */
export async function ensureCopilotToken(
    githubToken: string,
    fetchImpl: typeof fetch = fetch,
): Promise<string> {
    if (!githubToken) return githubToken;
    if (hasFreshCopilotToken(githubToken) && cache) return cache.token;

    try {
        const res = await fetchImpl(COPILOT_TOKEN_URL, {
            method: 'GET',
            headers: {
                Authorization: `token ${githubToken}`,
                Accept: 'application/json',
                'User-Agent': 'GitHubCopilotChat/0.26.7',
                'Editor-Version': 'vscode/1.104.1',
            },
            signal: AbortSignal.timeout(15_000),
        });
        const data = (await res.json().catch(() => null)) as { token?: string; expires_at?: number } | null;
        if (res.ok && data?.token) {
            const expiresAt = typeof data.expires_at === 'number' && data.expires_at > 0
                ? data.expires_at * 1000
                : Date.now() + 25 * 60_000;
            cache = { token: data.token, expiresAt, sourceKey: githubToken };
            return data.token;
        }
    } catch {
        // Exchange is best-effort; see fallback below.
    }
    return githubToken;
}
