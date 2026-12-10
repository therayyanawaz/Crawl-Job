/** Device-code subscription sign-in: request shape, polling, refresh, storage. */

const tests = [];

function fakeFetchOf(routes) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        for (const [match, respond] of routes) {
            if (String(url).includes(match)) return respond(url, init);
        }
        return new Response('{}', { status: 404 });
    };
    return { fetchImpl, calls };
}

function jwtWithClaims(claims) {
    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${enc({ alg: 'none' })}.${enc(claims)}.sig`;
}

tests.push({
    name: 'device-code login polls, exchanges, and stores tokens with the account id',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-sub-'));
        process.env.CRAWL_JOB_SUBSCRIPTION_PATH = path.join(dir, 'sub.json');
        try {
            const access = jwtWithClaims({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-42' } });
            let polls = 0;
            const { fetchImpl, calls } = fakeFetchOf([
                ['deviceauth/usercode', async () => new Response(JSON.stringify({
                    device_auth_id: 'dev-1', user_code: 'ABCD-1234', interval: '1',
                }), { status: 200, headers: { 'content-type': 'application/json' } })],
                ['deviceauth/token', async () => {
                    polls++;
                    if (polls === 1) return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 403 });
                    return new Response(JSON.stringify({ authorization_code: 'code-1', code_verifier: 'ver-1' }), { status: 200 });
                }],
                ['oauth/token', async () => new Response(JSON.stringify({
                    access_token: access, refresh_token: 'refresh-1', expires_in: 3600,
                }), { status: 200 })],
            ]);
            const { loginWithDeviceCode, readSubscriptionTokens, accountIdFromToken } = await import('../dist/utils/subscriptionAuth.js');
            if (accountIdFromToken(access) !== 'acct-42') throw new Error('account id not read from JWT claim');
            let shown = null;
            const tokens = await loginWithDeviceCode({
                fetchImpl,
                sleep: async () => {},
                onUserCode: (c) => { shown = c; },
            });
            if (!shown || shown.userCode !== 'ABCD-1234') throw new Error('user code not surfaced');
            if (shown.url !== 'https://auth.openai.com/codex/device') throw new Error('verification url wrong');
            if (tokens.refreshToken !== 'refresh-1' || tokens.accountId !== 'acct-42') throw new Error('tokens incomplete');
            const stored = readSubscriptionTokens();
            if (!stored || stored.accessToken !== access) throw new Error('tokens not persisted');
            const exchange = calls.find((c) => c.url.includes('oauth/token'));
            if (!exchange.init.body.includes('grant_type=authorization_code')) throw new Error('exchange not form grant');
            if (!exchange.init.body.includes('code_verifier=ver-1')) throw new Error('verifier missing');
        } finally {
            delete process.env.CRAWL_JOB_SUBSCRIPTION_PATH;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    },
});

tests.push({
    name: 'an expiring access token is refreshed before use and the new refresh token is kept',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-sub-'));
        process.env.CRAWL_JOB_SUBSCRIPTION_PATH = path.join(dir, 'sub.json');
        try {
            const sub = await import('../dist/utils/subscriptionAuth.js');
            sub.saveSubscriptionTokens({
                accessToken: 'old-access', refreshToken: 'old-refresh',
                accountId: 'acct-1', expiresAt: Date.now() + 60_000,
            });
            const { fetchImpl, calls } = fakeFetchOf([
                ['oauth/token', async () => new Response(JSON.stringify({
                    access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200,
                }), { status: 200 })],
            ]);
            const fresh = await sub.ensureFreshSubscriptionTokens(fetchImpl);
            if (!fresh || fresh.accessToken !== 'new-access') throw new Error('token not refreshed');
            if (fresh.refreshToken !== 'new-refresh') throw new Error('rotated refresh token lost');
            if (fresh.accountId !== 'acct-1') throw new Error('account id lost on refresh');
            const body = calls[0].init.body;
            if (!body.includes('grant_type=refresh_token') || !body.includes('old-refresh')) {
                throw new Error('refresh request shape wrong: ' + body);
            }
            const stored = sub.readSubscriptionTokens();
            if (!stored || stored.accessToken !== 'new-access') throw new Error('refreshed token not persisted');
        } finally {
            delete process.env.CRAWL_JOB_SUBSCRIPTION_PATH;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    },
});

tests.push({
    name: 'subscription config resolves from stored tokens and never from OPENAI_API_KEY',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-sub-'));
        process.env.CRAWL_JOB_SUBSCRIPTION_PATH = path.join(dir, 'sub.json');
        const prevModel = process.env.MODEL_ID;
        const prevKey = process.env.OPENAI_API_KEY;
        process.env.MODEL_ID = 'openai-codex/gpt-6.2-sol';
        process.env.OPENAI_API_KEY = 'sk-must-not-be-used';
        try {
            const sub = await import('../dist/utils/subscriptionAuth.js');
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            let cfg = bridge.loadLLMConfig();
            if (!cfg.configError || !/login/.test(cfg.configError)) {
                throw new Error('missing sign-in must be a named config error: ' + cfg.configError);
            }
            if (cfg.apiKey === 'sk-must-not-be-used') throw new Error('API key leaked into subscription config');
            sub.saveSubscriptionTokens({
                accessToken: 'sub-token', refreshToken: 'r', accountId: 'acct-9',
                expiresAt: Date.now() + 3_600_000,
            });
            cfg = bridge.loadLLMConfig();
            if (cfg.transport !== 'codex-responses') throw new Error('transport=' + cfg.transport);
            if (cfg.authMode !== 'subscription') throw new Error('authMode=' + cfg.authMode);
            if (cfg.apiKey !== 'sub-token' || cfg.accountId !== 'acct-9') throw new Error('stored token not resolved');
            if (!cfg.baseUrl.includes('chatgpt.com/backend-api/codex')) throw new Error('base=' + cfg.baseUrl);
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
        } finally {
            if (prevModel === undefined) delete process.env.MODEL_ID; else process.env.MODEL_ID = prevModel;
            if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
            delete process.env.CRAWL_JOB_SUBSCRIPTION_PATH;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    },
});

export default tests;
