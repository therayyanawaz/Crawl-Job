/** Copilot token exchange: GitHub token -> short-lived Copilot token. */

const tests = [];

function jsonResponse(status, body) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
}

tests.push({
    name: 'copilot: exchanges the GitHub token at api.github.com and caches it',
    run: async () => {
        const { ensureCopilotToken, resetCopilotTokenCache, COPILOT_TOKEN_URL } =
            await import('../dist/utils/copilotAuth.js');
        resetCopilotTokenCache();
        let calls = 0;
        let seenUrl = '';
        let seenAuth = '';
        const fakeFetch = async (url, init) => {
            calls++;
            seenUrl = String(url);
            seenAuth = init.headers.Authorization;
            return jsonResponse(200, { token: 'copilot-session-token', expires_at: Math.floor((Date.now() + 30 * 60_000) / 1000) });
        };
        const first = await ensureCopilotToken('gh-token-1', fakeFetch);
        if (first !== 'copilot-session-token') throw new Error(first);
        if (seenUrl !== COPILOT_TOKEN_URL) throw new Error(seenUrl);
        if (seenUrl !== 'https://api.github.com/copilot_internal/v2/token') throw new Error(seenUrl);
        if (seenAuth !== 'token gh-token-1') throw new Error(seenAuth);
        const second = await ensureCopilotToken('gh-token-1', fakeFetch);
        if (second !== 'copilot-session-token') throw new Error(second);
        if (calls !== 1) throw new Error(`expected 1 exchange call, got ${calls}`);
        resetCopilotTokenCache();
    },
});

tests.push({
    name: 'copilot: falls back to the raw GitHub token when exchange fails',
    run: async () => {
        const { ensureCopilotToken, resetCopilotTokenCache } = await import('../dist/utils/copilotAuth.js');
        resetCopilotTokenCache();
        const fakeFetch = async () => jsonResponse(404, { message: 'not found' });
        const token = await ensureCopilotToken('gh-token-2', fakeFetch);
        if (token !== 'gh-token-2') throw new Error(token);
        resetCopilotTokenCache();
    },
});

export default tests;
