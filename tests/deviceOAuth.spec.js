/** Device-code OAuth (xAI/MiniMax) and Qwen CLI file sign-in. */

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

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json' },
});

const formBody = (init) => new URLSearchParams(String(init.body ?? ''));

tests.push({
    name: 'xai device login uses discovery token endpoint and proxy headers exist',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-device-'));
        process.env.CRAWL_JOB_DEVICE_OAUTH_PATH = path.join(dir, 'oauth.json');
        try {
            const oauth = await import('../dist/utils/deviceOAuthAuth.js');
            if (oauth.XAI_GROK_PROXY_HEADERS['X-XAI-Token-Auth'] !== 'xai-grok-cli') throw new Error('missing proxy headers');
            const { fetchImpl, calls } = fakeFetchOf([
                ['auth.x.ai/oauth2/device/code', () => json({
                    device_code: 'dc-xai', user_code: 'XAI-CODE',
                    verification_uri: 'https://auth.x.ai/oauth2/device',
                    interval: 1, expires_in: 600,
                })],
                ['auth.x.ai/oauth2/token', () => json({
                    access_token: 'xai-access', refresh_token: 'xai-refresh', expires_in: 21600, token_type: 'Bearer',
                })],
            ]);
            const tokens = await oauth.loginXaiDevice({ fetchImpl, sleep: async () => {} });
            if (tokens.accessToken !== 'xai-access') throw new Error('bad xai token');
            if (!calls.some((c) => c.url.includes('auth.x.ai/oauth2/device/code'))) throw new Error('device code not requested');
            if (oauth.readDeviceTokens('xai-oauth')?.accessToken !== 'xai-access') throw new Error('xai tokens not stored');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            delete process.env.CRAWL_JOB_DEVICE_OAUTH_PATH;
        }
    },
});

tests.push({
    name: 'minimax device login polls user_code and stores tokens',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-device-'));
        process.env.CRAWL_JOB_DEVICE_OAUTH_PATH = path.join(dir, 'oauth.json');
        try {
            const oauth = await import('../dist/utils/deviceOAuthAuth.js');
            let polls = 0;
            const { fetchImpl } = fakeFetchOf([
                ['/oauth/code', () => json({
                    user_code: 'MINI-CODE',
                    verification_uri: 'https://platform.minimax.io/oauth-authorize?user_code=MINI-CODE&client=OpenClaw',
                    expired_in: 600, interval: 1,
                })],
                ['/oauth/token', () => {
                    polls += 1;
                    if (polls === 1) return json({ status: 'pending' });
                    return json({
                        status: 'success', access_token: 'mini-access', refresh_token: 'mini-refresh',
                        expired_in: 3600, token_type: 'Bearer', notification_message: 'hello',
                    });
                }],
            ]);
            const tokens = await oauth.loginMinimaxDevice({ fetchImpl, sleep: async () => {} });
            if (tokens.accessToken !== 'mini-access') throw new Error('bad minimax token');
            if (oauth.readDeviceTokens('minimax-oauth')?.accessToken !== 'mini-access') throw new Error('minimax tokens not stored');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            delete process.env.CRAWL_JOB_DEVICE_OAUTH_PATH;
        }
    },
});

tests.push({
    name: 'qwen CLI tokens are read, refreshed, and missing file is named',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-qwen-'));
        const credsPath = path.join(dir, 'oauth_creds.json');
        process.env.QWEN_OAUTH_CREDS_PATH = credsPath;
        try {
            const qwen = await import('../dist/utils/qwenAuth.js');
            if (qwen.readQwenCliTokens() !== null) throw new Error('missing qwen file must read as null');
            fs.writeFileSync(credsPath, JSON.stringify({
                access_token: 'qwen-access-1', refresh_token: 'qwen-refresh-1',
                token_type: 'Bearer', resource_url: 'portal.qwen.ai',
                expiry_date: Date.now() - 1000,
            }));
            const { fetchImpl, calls } = fakeFetchOf([
                ['chat.qwen.ai/api/v1/oauth2/token', (url, init) => {
                    const body = formBody(init);
                    if (body.get('refresh_token') !== 'qwen-refresh-1') throw new Error('wrong refresh token sent');
                    return json({ access_token: 'qwen-access-2', refresh_token: 'qwen-refresh-2', expires_in: 21600 });
                }],
            ]);
            const fresh = await qwen.ensureFreshQwenTokens(fetchImpl);
            if (!fresh || fresh.accessToken !== 'qwen-access-2') throw new Error('qwen refresh failed');
            if (!calls.some((c) => c.url.includes('chat.qwen.ai'))) throw new Error('qwen token URL not called');
            const onDisk = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
            if (onDisk.access_token !== 'qwen-access-2') throw new Error('qwen refresh not persisted');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            delete process.env.QWEN_OAUTH_CREDS_PATH;
        }
    },
});

tests.push({
    name: 'device-oauth bridge routes use stored tokens and fail closed without sign-in',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-bridge-'));
        process.env.CRAWL_JOB_DEVICE_OAUTH_PATH = path.join(dir, 'oauth.json');
        process.env.CRAWL_JOB_SUBSCRIPTION_PATH = path.join(dir, 'sub.json');
        delete process.env.MODEL_ID;
        try {
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const loadFor = (modelId) => {
                const prev = process.env.MODEL_ID;
                process.env.MODEL_ID = modelId;
                try { return bridge.loadLLMConfig(); } finally {
                    if (prev === undefined) delete process.env.MODEL_ID; else process.env.MODEL_ID = prev;
                }
            };
            const oauth = await import('../dist/utils/deviceOAuthAuth.js');
            for (const [modelId, provider] of [
                ['xai-oauth/grok-4.5', 'xai-oauth'],
                ['minimax-oauth/MiniMax-M2', 'minimax-oauth'],
            ]) {
                const cfg = loadFor(modelId);
                if (!cfg.configError || !/login/.test(cfg.configError)) {
                    throw new Error(`${provider} without sign-in must fail closed, got: ${cfg.configError}`);
                }
                oauth.saveDeviceTokens(provider, {
                    accessToken: `${provider}-token`, refreshToken: `${provider}-refresh`,
                    expiresAt: Date.now() + 3600_000,
                });
                const signed = loadFor(modelId);
                if (signed.apiKey !== `${provider}-token`) throw new Error(`${provider} token not used: ${signed.apiKey}`);
                if (signed.authMode !== 'subscription') throw new Error(`${provider} authMode must be subscription`);
                if (!signed.baseUrl) throw new Error(`${provider} base URL missing`);
            }
            // Qwen: no CLI file -> named discontinued guidance, not a silent key path.
            process.env.QWEN_OAUTH_CREDS_PATH = path.join(dir, 'missing.json');
            const qwenCfg = loadFor('qwen-oauth/qwen3.8-max');
            if (!qwenCfg.configError || !/discontinued/.test(qwenCfg.configError)) {
                throw new Error(`qwen without CLI file must name the discontinued flow, got: ${qwenCfg.configError}`);
            }
            fs.writeFileSync(path.join(dir, 'missing.json'), JSON.stringify({
                access_token: 'qwen-token', refresh_token: 'qwen-refresh',
                expiry_date: Date.now() + 3600_000,
            }));
            const qwenSigned = loadFor('qwen-oauth/qwen3.8-max');
            if (qwenSigned.apiKey !== 'qwen-token') throw new Error('qwen CLI token not used');
            if (qwenSigned.baseUrl !== 'https://portal.qwen.ai/v1') throw new Error(`bad qwen base: ${qwenSigned.baseUrl}`);
            // Azure: endpoint + key required, never another provider's key.
            delete process.env.AZURE_FOUNDRY_BASE_URL;
            delete process.env.AZURE_FOUNDRY_API_KEY;
            const azureMissing = loadFor('azure-foundry/gpt-5.5');
            if (!azureMissing.configError || !/AZURE_FOUNDRY_BASE_URL/.test(azureMissing.configError)) {
                throw new Error(`azure without endpoint must name AZURE_FOUNDRY_BASE_URL, got: ${azureMissing.configError}`);
            }
            process.env.AZURE_FOUNDRY_BASE_URL = 'https://example.services.ai.azure.com/openai/v1/';
            process.env.AZURE_FOUNDRY_API_KEY = 'azure-key-test';
            const azure = loadFor('azure-foundry/gpt-5.5');
            if (azure.apiKey !== 'azure-key-test') throw new Error('azure key not used');
            if (azure.baseUrl !== 'https://example.services.ai.azure.com/openai/v1') throw new Error(`bad azure base: ${azure.baseUrl}`);
            // Still catalog-only: bedrock/vertex/moa fail closed.
            for (const modelId of ['bedrock/some/model', 'vertex/some/model', 'moa/some/model']) {
                const cfg = loadFor(modelId);
                if (!cfg.configError || !/catalog-only/.test(cfg.configError)) {
                    throw new Error(`${modelId} must stay catalog-only, got: ${cfg.configError}`);
                }
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            delete process.env.CRAWL_JOB_DEVICE_OAUTH_PATH;
            delete process.env.CRAWL_JOB_SUBSCRIPTION_PATH;
            delete process.env.QWEN_OAUTH_CREDS_PATH;
            delete process.env.AZURE_FOUNDRY_BASE_URL;
            delete process.env.AZURE_FOUNDRY_API_KEY;
        }
    },
});

export default tests;
