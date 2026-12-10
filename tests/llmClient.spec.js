/** W26 — one LLM transport, one retry policy, capability-driven requests. */

const tests = [];

const baseConfig = (over = {}) => ({
    provider: 'openai',
    modelId: 'openai/gpt-6.2-sol',
    modelName: 'gpt-6.2-sol',
    apiKey: 'sk-test',
    authMode: 'api_key',
    transport: 'responses',
    accountId: null,
    reasoningEffort: null,
    baseUrl: 'https://api.example.test',
    apiFormat: 'openai',
    authHeader: 'Authorization',
    extraHeaders: {},
    timeoutMs: 5000,
    ...over,
});

function response(status, body = '{}', headers = {}) {
    return new Response(body, { status, headers });
}

tests.push({
    name: 'each provider format produces its own request shape and auth',
    run: async () => {
        const { buildChatRequest } = await import('../dist/services/llmClient.js');
        const messages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];

        const openai = buildChatRequest(baseConfig(), messages);
        if (openai.url !== 'https://api.example.test/v1/responses') throw new Error('responses url: ' + openai.url);
        if (openai.init.headers.Authorization !== 'Bearer sk-test') throw new Error('bearer missing');
        const openaiBody = JSON.parse(openai.init.body);
        if (openaiBody.stream !== true || openaiBody.store !== false) throw new Error('responses flags missing');
        if (openaiBody.instructions !== 'sys') throw new Error('instructions lost');

        const codex = buildChatRequest(baseConfig({
            provider: 'openai-codex', modelId: 'openai-codex/gpt-6.2-sol',
            apiKey: 'oauth-token', accountId: 'acct-1', authMode: 'subscription',
            transport: 'codex-responses', baseUrl: 'https://chatgpt.com/backend-api/codex',
        }), messages);
        if (codex.url !== 'https://chatgpt.com/backend-api/codex/responses') throw new Error('codex url: ' + codex.url);
        if (codex.init.headers['chatgpt-account-id'] !== 'acct-1') throw new Error('account header missing');
        const codexBody = JSON.parse(codex.init.body);
        if (codexBody.max_output_tokens !== undefined) throw new Error('codex must not send max_output_tokens');
        if (!codexBody.include.includes('reasoning.encrypted_content')) throw new Error('codex include missing');

        const anthropic = buildChatRequest(baseConfig({ provider: 'anthropic', apiFormat: 'anthropic', authHeader: 'x-api-key', apiKey: 'ak' }), messages);
        if (anthropic.url !== 'https://api.example.test/v1/messages') throw new Error(anthropic.url);
        if (anthropic.init.headers['x-api-key'] !== 'ak') throw new Error('anthropic key missing');
        const anthropicBody = JSON.parse(anthropic.init.body);
        if (anthropicBody.system !== 'sys') throw new Error('system prompt lost');

        const gemini = buildChatRequest(baseConfig({ provider: 'google', apiFormat: 'gemini', apiKey: 'g-key' }), messages);
        if (!gemini.url.includes(':generateContent')) throw new Error(gemini.url);
        if (gemini.url.includes('?key=')) throw new Error('Gemini key must not be in the URL: ' + gemini.url);
        if (gemini.init.headers['x-goog-api-key'] !== 'g-key') throw new Error('Gemini x-goog-api-key header missing');

        const ollama = buildChatRequest(baseConfig({ provider: 'ollama', apiFormat: 'ollama', apiKey: null, baseUrl: 'http://127.0.0.1:11434' }), messages);
        if (ollama.url !== 'http://127.0.0.1:11434/api/chat') throw new Error(ollama.url);

        // Hermes Copilot plugin rule: GPT models go to /responses, Claude/Gemini to /chat/completions.
        const copilotGpt = buildChatRequest(baseConfig({
            provider: 'github-copilot', modelId: 'github-copilot/gpt-6.2-sol', modelName: 'gpt-6.2-sol',
            transport: 'responses', baseUrl: 'https://api.githubcopilot.com',
        }), messages);
        if (copilotGpt.url !== 'https://api.githubcopilot.com/responses') throw new Error('copilot gpt url: ' + copilotGpt.url);
        const copilotClaude = buildChatRequest(baseConfig({
            provider: 'github-copilot', modelId: 'github-copilot/claude-sonnet-5.5', modelName: 'claude-sonnet-5.5',
            transport: 'chat-completions', baseUrl: 'https://api.githubcopilot.com',
        }), messages);
        if (copilotClaude.url !== 'https://api.githubcopilot.com/chat/completions') throw new Error('copilot claude url: ' + copilotClaude.url);
    },
});

tests.push({
    name: 'capabilities clamp the output cap per provider',
    run: async () => {
        const { capabilitiesFor, buildChatRequest } = await import('../dist/services/llmClient.js');
        const caps = capabilitiesFor(baseConfig());
        if (caps.maxOutputTokens !== 128_000) throw new Error('responses cap=' + caps.maxOutputTokens);
        const built = buildChatRequest(baseConfig(), [{ role: 'user', content: 'x' }], { maxOutputTokens: 999_999 });
        const body = JSON.parse(built.init.body);
        if (body.max_output_tokens > caps.maxOutputTokens) throw new Error('cap not clamped: ' + body.max_output_tokens);
        const classic = buildChatRequest(baseConfig({ transport: 'chat-completions' }), [{ role: 'user', content: 'x' }]);
        if (classic.url !== 'https://api.example.test/v1/chat/completions') throw new Error('chat url: ' + classic.url);
    },
});

tests.push({
    name: 'a configuration error fails before any request is made',
    run: async () => {
        const { executeChat, LLMClientError } = await import('../dist/services/llmClient.js');
        try {
            await executeChat(baseConfig({ configError: 'missing credential for openai' }), [{ role: 'user', content: 'x' }]);
            throw new Error('invalid config was sent to the network');
        } catch (err) {
            if (!(err instanceof LLMClientError)) throw err;
            if (!err.message.includes('missing credential')) throw new Error(err.message);
        }
    },
});

tests.push({
    name: 'a 401 is not retried but a 429 is, with Retry-After honoured',
    run: async () => {
        const { retryFetch } = await import('../dist/services/llmClient.js');
        let calls = 0;
        const unauthorized = async () => { calls++; return response(401); };
        const first = await retryFetch('http://x', { method: 'GET' }, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, totalBudgetMs: 1000, jitterRatio: 0 }, unauthorized);
        if (calls !== 1) throw new Error('401 retried ' + calls + ' times');
        if (first.attempts !== 1) throw new Error('attempts=' + first.attempts);

        calls = 0;
        const sleeps = [];
        const limited = async () => { calls++; return calls === 1 ? response(429, '', { 'retry-after': '7' }) : response(200); };
        const second = await retryFetch('http://x', {}, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 60_000, totalBudgetMs: 60_000, jitterRatio: 0 }, limited, async (ms) => { sleeps.push(ms); });
        if (second.response.status !== 200) throw new Error('did not recover');
        if (sleeps[0] !== 7000) throw new Error('Retry-After ignored: ' + sleeps[0]);
    },
});

tests.push({
    name: 'retries stop at the attempt limit and at the total budget',
    run: async () => {
        const { retryFetch } = await import('../dist/services/llmClient.js');
        let calls = 0;
        const always500 = async () => { calls++; return response(503); };
        const result = await retryFetch('http://x', {}, { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 2, totalBudgetMs: 60_000, jitterRatio: 0 }, always500, async () => {});
        if (calls !== 4) throw new Error('calls=' + calls);
        if (result.response.status !== 503) throw new Error('last response not returned');

        calls = 0;
        // Real sleeps: the budget is elapsed time, so a fake clock would not exercise it.
        await retryFetch('http://x', {}, { maxAttempts: 9, baseDelayMs: 40, maxDelayMs: 40, totalBudgetMs: 100, jitterRatio: 0 }, always500);
        if (calls > 4) throw new Error('budget not enforced: ' + calls + ' attempts');
    },
});

tests.push({
    name: 'a network failure is retried and then reported with a redacted message',
    run: async () => {
        const { retryFetch, LLMClientError } = await import('../dist/services/llmClient.js');
        let calls = 0;
        const boom = async () => { calls++; throw new Error('connect ECONNREFUSED token=sk-secretvalue123'); };
        try {
            await retryFetch('http://x', {}, { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2, totalBudgetMs: 1000, jitterRatio: 0 }, boom, async () => {});
            throw new Error('network error swallowed');
        } catch (err) {
            if (!(err instanceof LLMClientError)) throw err;
            if (calls !== 2) throw new Error('calls=' + calls);
            if (err.message.includes('sk-secretvalue123')) throw new Error('secret leaked in error');
        }
    },
});

tests.push({
    name: 'executeChat completes against a local endpoint and reports HTTP errors',
    run: async () => {
        const http = await import('node:http');
        const { executeChat } = await import('../dist/services/llmClient.js');
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                const parsed = JSON.parse(body);
                if (parsed.model === 'fail-model') {
                    res.writeHead(401, { 'content-type': 'application/json' });
                    res.end('{"error":"bad key"}');
                    return;
                }
                if (req.url === '/v1/responses') {
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.end('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'HEL' }) + '\n\n' +
                        'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'LO' }) + '\n\n');
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ message: { content: 'HELLO' } }] }));
            });
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        const config = baseConfig({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 3000 });
        try {
            const text = await executeChat(config, [{ role: 'user', content: 'hi' }], { retry: { maxAttempts: 1 } });
            if (text !== 'HELLO') throw new Error('text=' + text);
            try {
                await executeChat({ ...config, modelName: 'fail-model' }, [{ role: 'user', content: 'hi' }], { retry: { maxAttempts: 1 } });
                throw new Error('401 did not throw');
            } catch (err) {
                if (!/401/.test(err.message)) throw new Error(err.message);
            }
        } finally {
            await new Promise((r) => server.close(r));
        }
    },
});

tests.push({
    name: 'client code no longer carries its own provider request and retry logic',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const jd = readFileSync('src/services/jdEvaluator.ts', 'utf8');
        const extractor = readFileSync('src/services/llmExtractor.ts', 'utf8');
        if (/fetch\(url, \{\s*method: 'POST'/.test(jd)) throw new Error('jdEvaluator still posts directly');
        if (/async function call(OpenAI|Anthropic|Gemini|Ollama)\(/.test(jd)) throw new Error('duplicate provider callers remain');
        if (!/DEFAULT_RETRY_POLICY/.test(extractor)) throw new Error('extractor does not share the retry policy');
        if (!/describeHealthProbe\(config\)/.test(extractor)) throw new Error('health probe ignores capabilities');
    },
});

export default tests;
