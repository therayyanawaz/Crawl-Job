/** Custom provider: config resolution for both styles, request shapes, error paths. */

const tests = [];

const SAVED_ENV = ['MODEL_ID', 'CUSTOM_BASE_URL', 'CUSTOM_API_KEY', 'CUSTOM_API_STYLE', 'CUSTOM_MODEL'];

function snapshotEnv() {
    const saved = {};
    for (const name of SAVED_ENV) saved[name] = process.env[name];
    return saved;
}

function restoreEnv(saved) {
    for (const name of SAVED_ENV) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
    }
}

/** Starts a local fake server that records the last request and replies per style. */
async function fakeServer(reply) {
    const http = await import('node:http');
    const seen = { url: null, headers: {}, body: '' };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            seen.url = req.url;
            seen.headers = req.headers;
            seen.body = body;
            const payload = reply(req.url, body);
            res.writeHead(payload.status ?? 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload.json));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return { server, seen, base: `http://127.0.0.1:${port}` };
}

tests.push({
    name: 'custom openai style resolves base, key, model and chat path',
    run: async () => {
        const saved = snapshotEnv();
        try {
            process.env.MODEL_ID = 'custom/my-model';
            process.env.CUSTOM_BASE_URL = 'http://127.0.0.1:9999/v1';
            process.env.CUSTOM_API_KEY = 'custom-key-123';
            delete process.env.CUSTOM_API_STYLE;
            delete process.env.CUSTOM_MODEL;
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const client = await import('../dist/services/llmClient.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            if (cfg.provider !== 'custom') throw new Error('provider=' + cfg.provider);
            if (cfg.apiFormat !== 'openai') throw new Error('format=' + cfg.apiFormat);
            if (cfg.transport !== 'chat-completions') throw new Error('transport=' + cfg.transport);
            if (cfg.baseUrl !== 'http://127.0.0.1:9999/v1') throw new Error('base=' + cfg.baseUrl);
            if (cfg.modelName !== 'my-model') throw new Error('model=' + cfg.modelName);
            if (cfg.apiKey !== 'custom-key-123') throw new Error('key not read from CUSTOM_API_KEY');

            const built = client.buildChatRequest(cfg, [{ role: 'user', content: 'hi' }]);
            if (built.url !== 'http://127.0.0.1:9999/v1/chat/completions') throw new Error('url=' + built.url);
            if (built.init.headers.Authorization !== 'Bearer custom-key-123') {
                throw new Error('bearer header missing: ' + JSON.stringify(built.init.headers));
            }
            const body = JSON.parse(built.init.body);
            if (body.model !== 'my-model') throw new Error('body model=' + body.model);
            if (!Array.isArray(body.messages)) throw new Error('openai body has no messages array');

            const probe = client.describeHealthProbe(cfg);
            if (probe.url !== 'http://127.0.0.1:9999/v1/models') throw new Error('probe=' + probe.url);
        } finally {
            restoreEnv(saved);
        }
    },
});

tests.push({
    name: 'custom openai style works with a bare host base URL (adds /v1)',
    run: async () => {
        const saved = snapshotEnv();
        try {
            process.env.MODEL_ID = 'custom/acme/model-x';
            process.env.CUSTOM_BASE_URL = 'http://127.0.0.1:9999';
            process.env.CUSTOM_API_KEY = '';
            delete process.env.CUSTOM_API_STYLE;
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const client = await import('../dist/services/llmClient.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            if (cfg.modelName !== 'acme/model-x') throw new Error('slash model lost: ' + cfg.modelName);
            if (cfg.apiKey !== null) throw new Error('empty key must stay null, got ' + cfg.apiKey);
            const built = client.buildChatRequest(cfg, [{ role: 'user', content: 'hi' }]);
            if (built.url !== 'http://127.0.0.1:9999/v1/chat/completions') throw new Error('url=' + built.url);
        } finally {
            restoreEnv(saved);
        }
    },
});

tests.push({
    name: 'custom anthropic style resolves headers and messages path',
    run: async () => {
        const saved = snapshotEnv();
        try {
            process.env.MODEL_ID = 'custom/claude-clone';
            process.env.CUSTOM_BASE_URL = 'http://127.0.0.1:9999';
            process.env.CUSTOM_API_KEY = 'anthropic-style-key';
            process.env.CUSTOM_API_STYLE = 'anthropic';
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const client = await import('../dist/services/llmClient.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            if (cfg.apiFormat !== 'anthropic') throw new Error('format=' + cfg.apiFormat);
            if (cfg.authHeader !== 'x-api-key') throw new Error('authHeader=' + cfg.authHeader);
            if (cfg.extraHeaders['anthropic-version'] !== '2023-06-01') {
                throw new Error('anthropic-version missing: ' + JSON.stringify(cfg.extraHeaders));
            }

            const built = client.buildChatRequest(cfg, [
                { role: 'system', content: 'sys' },
                { role: 'user', content: 'hi' },
            ]);
            if (built.url !== 'http://127.0.0.1:9999/v1/messages') throw new Error('url=' + built.url);
            if (built.init.headers['x-api-key'] !== 'anthropic-style-key') throw new Error('x-api-key missing');
            const body = JSON.parse(built.init.body);
            if (body.system !== 'sys') throw new Error('system prompt lost');
            if (body.model !== 'claude-clone') throw new Error('body model=' + body.model);
        } finally {
            restoreEnv(saved);
        }
    },
});

tests.push({
    name: 'custom anthropic style does not duplicate /v1 when the base already has it',
    run: async () => {
        const saved = snapshotEnv();
        try {
            process.env.MODEL_ID = 'custom/claude-clone';
            process.env.CUSTOM_BASE_URL = 'http://127.0.0.1:9999/v1';
            process.env.CUSTOM_API_KEY = 'k';
            process.env.CUSTOM_API_STYLE = 'claude';
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const client = await import('../dist/services/llmClient.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            const built = client.buildChatRequest(cfg, [{ role: 'user', content: 'hi' }]);
            if (built.url !== 'http://127.0.0.1:9999/v1/messages') throw new Error('duplicated /v1: ' + built.url);
        } finally {
            restoreEnv(saved);
        }
    },
});

tests.push({
    name: 'custom provider fails closed on missing base URL, style, and model',
    run: async () => {
        const saved = snapshotEnv();
        try {
            const bridge = await import('../dist/utils/modelSelectBridge.js');

            process.env.MODEL_ID = 'custom/some-model';
            delete process.env.CUSTOM_BASE_URL;
            delete process.env.CUSTOM_API_STYLE;
            delete process.env.CUSTOM_MODEL;
            let cfg = bridge.loadLLMConfig();
            if (!cfg.configError || !/CUSTOM_BASE_URL/.test(cfg.configError)) {
                throw new Error('missing base must be a named error: ' + cfg.configError);
            }

            process.env.CUSTOM_BASE_URL = 'http://127.0.0.1:9999/v1';
            process.env.CUSTOM_API_STYLE = 'banana';
            cfg = bridge.loadLLMConfig();
            if (!cfg.configError || !/CUSTOM_API_STYLE/.test(cfg.configError)) {
                throw new Error('bad style must be a named error: ' + cfg.configError);
            }

            delete process.env.CUSTOM_API_STYLE;
            process.env.MODEL_ID = 'custom';
            cfg = bridge.loadLLMConfig();
            if (!cfg.configError || !/model/.test(cfg.configError)) {
                throw new Error('missing model must be a named error: ' + cfg.configError);
            }

            process.env.CUSTOM_MODEL = 'from-env-model';
            cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('CUSTOM_MODEL fallback failed: ' + cfg.configError);
            if (cfg.modelName !== 'from-env-model') throw new Error('CUSTOM_MODEL not used: ' + cfg.modelName);
        } finally {
            restoreEnv(saved);
        }
    },
});

tests.push({
    name: 'custom openai style talks to a real local server end to end',
    run: async () => {
        const saved = snapshotEnv();
        const fake = await fakeServer((url, body) => {
            const parsed = JSON.parse(body || '{}');
            if (parsed.model !== 'fake-model') {
                return { status: 400, json: { error: 'bad model' } };
            }
            return {
                json: {
                    choices: [{ message: { content: '{"jobs":[]}' } }],
                    usage: { prompt_tokens: 10, completion_tokens: 5 },
                },
            };
        });
        try {
            process.env.MODEL_ID = 'custom/fake-model';
            process.env.CUSTOM_BASE_URL = fake.base + '/v1';
            process.env.CUSTOM_API_KEY = 'live-key';
            delete process.env.CUSTOM_API_STYLE;
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const client = await import('../dist/services/llmClient.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            const text = await client.executeChat(cfg, [{ role: 'user', content: 'hi' }], {
                retry: { maxAttempts: 1, totalBudgetMs: 5000 },
            });
            if (text !== '{"jobs":[]}') throw new Error('reply lost: ' + text);
            if (fake.seen.url !== '/v1/chat/completions') throw new Error('path=' + fake.seen.url);
            if (fake.seen.headers.authorization !== 'Bearer live-key') {
                throw new Error('auth header wrong: ' + JSON.stringify(fake.seen.headers));
            }
        } finally {
            restoreEnv(saved);
            await new Promise((resolve) => fake.server.close(resolve));
        }
    },
});

tests.push({
    name: 'custom anthropic style talks to a real local server end to end',
    run: async () => {
        const saved = snapshotEnv();
        const fake = await fakeServer((url, body) => {
            const parsed = JSON.parse(body || '{}');
            if (parsed.model !== 'fake-Muse') {
                return { status: 400, json: { error: 'bad model' } };
            }
            return {
                json: {
                    content: [{ type: 'text', text: 'hello from anthropic style' }],
                    usage: { input_tokens: 3, output_tokens: 4 },
                },
            };
        });
        try {
            process.env.MODEL_ID = 'custom/fake-Muse';
            process.env.CUSTOM_BASE_URL = fake.base;
            process.env.CUSTOM_API_KEY = 'claude-key';
            process.env.CUSTOM_API_STYLE = 'anthropic';
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const client = await import('../dist/services/llmClient.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            const text = await client.executeChat(cfg, [
                { role: 'system', content: 'be brief' },
                { role: 'user', content: 'hi' },
            ], { retry: { maxAttempts: 1, totalBudgetMs: 5000 } });
            if (text !== 'hello from anthropic style') throw new Error('reply lost: ' + text);
            if (fake.seen.url !== '/v1/messages') throw new Error('path=' + fake.seen.url);
            if (fake.seen.headers['x-api-key'] !== 'claude-key') {
                throw new Error('x-api-key wrong: ' + JSON.stringify(fake.seen.headers));
            }
            if (fake.seen.headers['anthropic-version'] !== '2023-06-01') {
                throw new Error('anthropic-version wrong: ' + JSON.stringify(fake.seen.headers));
            }
        } finally {
            restoreEnv(saved);
            await new Promise((resolve) => fake.server.close(resolve));
        }
    },
});

tests.push({
    name: 'custom request payloads follow the style in llmExtractor too',
    run: async () => {
        const saved = snapshotEnv();
        try {
            process.env.MODEL_ID = 'custom/fake-model';
            process.env.CUSTOM_BASE_URL = 'http://127.0.0.1:9999/v1';
            process.env.CUSTOM_API_KEY = 'k';
            delete process.env.CUSTOM_API_STYLE;
            const bridge = await import('../dist/utils/modelSelectBridge.js');
            const extractor = await import('../dist/services/llmExtractor.js');
            const cfg = bridge.loadLLMConfig();
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
            const payload = extractor.buildRequestPayload(cfg, 'markdown body '.repeat(10), 'https://example.test/jobs', 'TEST', false);
            if (payload.url !== 'http://127.0.0.1:9999/v1/chat/completions') throw new Error('url=' + payload.url);
        } finally {
            restoreEnv(saved);
        }
    },
});

export default tests;
