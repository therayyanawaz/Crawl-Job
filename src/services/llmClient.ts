/**
 * W26 — one LLM transport for every provider.
 *
 * Before this file each client (jdEvaluator, llmExtractor) carried its own
 * fetch call, its own provider switch and its own idea of when to retry. That
 * is how a 401 got retried three times, how a Retry-After header was ignored
 * on one path and honoured on another, and how capabilities (system role,
 * output cap, auth style) drifted between them.
 *
 * The request shape is derived from the provider's declared transport:
 * API-key OpenAI uses the Responses API (streaming, strict JSON schema,
 * reasoning controls); a ChatGPT subscription uses the Codex backend
 * Responses endpoint with the OAuth access token; Anthropic uses
 * output_config.format structured output; Gemini uses responseSchema;
 * Ollama takes a JSON schema in `format`. Chat Completions remains for
 * OpenAI-compatible providers. Every caller goes through
 * executeChat()/retryFetch(), so the retry policy is stated once.
 */

import type { LLMProviderConfig } from '../utils/modelSelectBridge.js';
import { redactText } from '../utils/redact.js';
import { ensureFreshSubscriptionTokens } from '../utils/subscriptionAuth.js';
import { getValidDeviceToken } from '../utils/deviceOAuthAuth.js';
import { ensureFreshQwenTokens } from '../utils/qwenAuth.js';
import { ensureCopilotToken } from '../utils/copilotAuth.js';

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface ChatOptions {
    temperature?: number;
    maxOutputTokens?: number;
    /** Per-attempt timeout. Defaults to the provider config, else 60 s. */
    timeoutMs?: number;
    /** Overrides the defaults below; used by tests and callers with a budget. */
    retry?: Partial<RetryPolicy>;
    /** Structured output: when set, the provider enforces this JSON schema server-side. */
    jsonSchema?: { name: string; schema: Record<string, unknown> };
    /** OpenAI reasoning effort for Responses transports. */
    reasoningEffort?: string;
}

export interface RetryPolicy {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    totalBudgetMs: number;
    jitterRatio: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
    maxAttempts: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    totalBudgetMs: 120_000,
    jitterRatio: 0.25,
};

export interface LLMCapabilities {
    format: 'openai' | 'anthropic' | 'gemini' | 'ollama';
    label: string;
    /** Where a chat completion is posted, relative to baseUrl. */
    chatPath: string;
    /** Where the model list lives, used by health checks. */
    modelsPath: string;
    /** Whether the provider accepts a system message without faking it as user text. */
    supportsSystemRole: boolean;
    maxOutputTokens: number;
    auth: 'bearer' | 'header' | 'query' | 'none';
    /** Streaming Responses transports fold server-sent events back to plain text. */
    streaming: boolean;
}

export function capabilitiesFor(config: LLMProviderConfig): LLMCapabilities {
    const isResponses = config.transport === 'responses' || config.transport === 'codex-responses';
    switch (config.apiFormat) {
        case 'anthropic': {
            // A custom Anthropic-compatible server may already carry /v1 in its
            // base URL; adding it again would break the request.
            const base = trimBase(config.baseUrl);
            const versioned = /\/v1$/i.test(base);
            return { format: 'anthropic', label: config.provider === 'custom' ? 'Custom (Anthropic style)' : 'Anthropic', chatPath: versioned ? '/messages' : '/v1/messages', modelsPath: versioned ? '/models' : '/v1/models', supportsSystemRole: true, maxOutputTokens: 128_000, auth: 'header', streaming: false };
        }
        case 'gemini':
            return { format: 'gemini', label: 'Gemini', chatPath: '', modelsPath: '/v1beta/models', supportsSystemRole: false, maxOutputTokens: 65_536, auth: 'query', streaming: false };
        case 'ollama':
            return { format: 'ollama', label: 'Ollama', chatPath: '/api/chat', modelsPath: '/api/tags', supportsSystemRole: true, maxOutputTokens: 8192, auth: 'none', streaming: false };
        default: {
            // Most bases already carry their version segment (/v1, /api/v3,
            // /api/paas/v4), so the chat path is just the resource. Bare hosts
            // (OpenAI, Copilot) still need /v1 prepended.
            const base = trimBase(config.baseUrl);
            const versioned = /\/(v1|v3|v4)$/i.test(base);
            // Hermes Copilot plugin: GPT models POST /responses, Claude/Gemini POST /chat/completions (no /v1 either way).
            const copilot = config.provider === 'github-copilot';
            const chatPath = copilot
                ? (isResponses ? '/responses' : '/chat/completions')
                : isResponses
                    ? (config.transport === 'codex-responses' ? '/responses' : '/v1/responses')
                    : (versioned ? '/chat/completions' : '/v1/chat/completions');
            let modelsPath = '/v1/models';
            if (copilot) {
                modelsPath = '/models';
            } else if (versioned) {
                // Keep the full version tail: /api/paas/v4/models, /api/v3/models, /openai/v1/models.
                // A base that is exactly /v1 takes /models, never /v1/models.
                const pathname = new URL(base).pathname.replace(/\/+$/, '');
                modelsPath = pathname === '/v1'
                    ? '/models'
                    : pathname.endsWith('/api/v1')
                        ? '/api/v1/models'
                        : (() => {
                            const segments = pathname.split('/').filter(Boolean);
                            return `/${segments.slice(-3).join('/')}/models`;
                        })();
            }
            return {
                format: 'openai', label: config.provider === 'custom' ? 'Custom (OpenAI style)' : 'OpenAI-compatible',
                chatPath,
                modelsPath, supportsSystemRole: true,
                maxOutputTokens: isResponses ? 128_000 : 8192, auth: 'bearer',
                streaming: isResponses,
            };
        }
    }
}

function trimBase(baseUrl: string): string {
    return (baseUrl || '').replace(/\/+$/, '');
}

export function authHeaders(config: LLMProviderConfig): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...config.extraHeaders };
    if (config.authHeader && config.apiKey) {
        headers[config.authHeader] = config.authHeader === 'Authorization' ? `Bearer ${config.apiKey}` : config.apiKey;
    }
    if (config.transport === 'codex-responses' && config.accountId) {
        headers['chatgpt-account-id'] = config.accountId;
    }
    return headers;
}

/** Fold a Responses SSE stream (or a plain Responses JSON body) into model text. */
export function extractResponsesText(data: unknown): string {
    if (typeof data === 'string') {
        try { return extractResponsesText(JSON.parse(data)); } catch { return data.trim(); }
    }
    const d = (data ?? {}) as { output_text?: string; output?: unknown };
    if (typeof d.output_text === 'string' && d.output_text) return d.output_text.trim();
    const chunks: string[] = [];
    const visit = (value: unknown): void => {
        if (typeof value === 'string') { chunks.push(value); return; }
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (!value || typeof value !== 'object') return;
        const rec = value as Record<string, unknown>;
        if (typeof rec.text === 'string' && rec.type !== 'reasoning') chunks.push(rec.text);
        if (Array.isArray(rec.output)) rec.output.forEach(visit);
        if (Array.isArray(rec.content)) rec.content.forEach(visit);
    };
    visit(d.output);
    return chunks.join('').trim();
}

export async function foldSseStream(response: Response): Promise<string> {
    const body = await response.text();
    const deltas: string[] = [];
    let completedText = '';
    for (const rawLine of body.split('\n')) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let event: Record<string, unknown> | null = null;
        try { event = JSON.parse(payload) as Record<string, unknown>; } catch { continue; }
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
            deltas.push(event.delta);
        } else if (event.type === 'response.completed') {
            const text = extractResponsesText(event.response);
            if (text) completedText = text;
        }
    }
    if (completedText) return completedText;
    if (deltas.length > 0) return deltas.join('').trim();
    try { return extractResponsesText(JSON.parse(body)); } catch { return body.trim(); }
}

export function buildChatRequest(
    config: LLMProviderConfig,
    messages: ChatMessage[],
    options: ChatOptions = {}
): { url: string; init: RequestInit; extract: (data: unknown) => string } {
    const caps = capabilitiesFor(config);
    const base = trimBase(config.baseUrl);
    const temperature = options.temperature ?? 0.4;
    const maxTokens = Math.min(options.maxOutputTokens ?? caps.maxOutputTokens, caps.maxOutputTokens);
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const conversation = messages.filter((m) => m.role !== 'system');

    if (caps.format === 'gemini') {
        const key = config.apiKey ?? '';
        if (!key) throw new LLMClientError('Gemini API key missing — set GEMINI_API_KEY in .env', { provider: config.provider, retryable: false });
        const model = encodeURIComponent(config.modelName);
        const generationConfig: Record<string, unknown> = { temperature, maxOutputTokens: maxTokens };
        if (options.jsonSchema) {
            generationConfig.responseMimeType = 'application/json';
            generationConfig.responseSchema = options.jsonSchema.schema;
        }
        return {
            url: `${base}/v1beta/models/${model}:generateContent`,
            init: {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: system ? `${system}\n\n${conversation.map((m) => m.content).join('\n')}` : conversation.map((m) => m.content).join('\n') }] }],
                    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
                    generationConfig,
                }),
            },
            extract: (data) => {
                const d = data as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
                return (d.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('\n').trim();
            },
        };
    }

    if (caps.format === 'anthropic') {
        const body: Record<string, unknown> = {
            model: config.modelName,
            system,
            messages: conversation.map((m) => ({ role: m.role, content: m.content })),
            max_tokens: maxTokens,
            temperature,
        };
        if (options.jsonSchema) {
            body.output_config = { format: { type: 'json_schema', schema: options.jsonSchema.schema } };
        }
        return {
            url: `${base}${caps.chatPath}`,
            init: {
                method: 'POST',
                headers: authHeaders(config),
                body: JSON.stringify(body),
            },
            extract: (data) => {
                const d = data as { content?: Array<{ type: string; text?: string }> };
                return (d.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').trim();
            },
        };
    }

    if (caps.format === 'ollama') {
        const ollamaBody: Record<string, unknown> = {
            model: config.modelName,
            messages,
            options: { temperature, num_predict: maxTokens },
            stream: false,
        };
        if (options.jsonSchema) ollamaBody.format = options.jsonSchema.schema;
        return {
            url: `${base}${caps.chatPath}`,
            init: {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(ollamaBody),
            },
            extract: (data) => {
                const d = data as { message?: { content?: string } };
                return (d.message?.content ?? '').trim();
            },
        };
    }

    if (isResponsesTransport(config)) {
        return buildResponsesRequest(config, caps, base, messages, options, temperature, maxTokens);
    }

    const chatBody: Record<string, unknown> = {
        model: config.modelName,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
    };
    if (options.jsonSchema) {
        chatBody.response_format = {
            type: 'json_schema',
            json_schema: { name: options.jsonSchema.name, strict: true, schema: options.jsonSchema.schema },
        };
    }
    return {
        url: `${base}${caps.chatPath}`,
        init: {
            method: 'POST',
            headers: authHeaders(config),
            body: JSON.stringify(chatBody),
        },
        extract: (data) => {
            const d = data as { choices?: Array<{ message?: { content?: string } }> };
            return (d.choices?.[0]?.message?.content ?? '').trim();
        },
    };
}

function isResponsesTransport(config: LLMProviderConfig): boolean {
    return config.transport === 'responses' || config.transport === 'codex-responses';
}

function buildResponsesRequest(
    config: LLMProviderConfig,
    caps: LLMCapabilities,
    base: string,
    messages: ChatMessage[],
    options: ChatOptions,
    temperature: number,
    maxTokens: number,
): { url: string; init: RequestInit; extract: (data: unknown) => string } {
    const isCodex = config.transport === 'codex-responses';
    const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
        || 'Follow the user request.';
    const input = messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role, content: m.content }));
    const effort = options.reasoningEffort ?? config.reasoningEffort ?? undefined;

    const body: Record<string, unknown> = {
        model: config.modelName,
        instructions,
        input,
        stream: true,
        store: false,
    };
    // The Codex subscription backend sizes output itself and rejects a cap.
    if (!isCodex) body.max_output_tokens = maxTokens;
    if (effort) body.reasoning = { effort };
    if (!isCodex && temperature !== undefined) body.temperature = temperature;
    if (options.jsonSchema) {
        body.text = {
            format: {
                type: 'json_schema',
                name: options.jsonSchema.name,
                strict: true,
                schema: options.jsonSchema.schema,
            },
        };
    }
    if (isCodex) body.include = ['reasoning.encrypted_content'];

    const url = isCodex || config.provider === 'github-copilot' ? `${base}/responses` : `${base}/v1/responses`;

    return {
        url,
        init: { method: 'POST', headers: authHeaders(config), body: JSON.stringify(body) },
        extract: (data) => extractResponsesText(data),
    };
}

export class LLMClientError extends Error {
    readonly status: number | null;
    readonly provider: string;
    readonly retryable: boolean;

    constructor(message: string, opts: { status?: number | null; provider?: string; retryable?: boolean } = {}) {
        super(message);
        this.name = 'LLMClientError';
        this.status = opts.status ?? null;
        this.provider = opts.provider ?? 'unknown';
        this.retryable = opts.retryable ?? false;
    }
}

/** 429 and 5xx are transient; every other 4xx is a configuration error. */
export function isRetryableStatus(status: number): boolean {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
    if (!value) return null;
    const seconds = Number.parseInt(value, 10);
    if (Number.isFinite(seconds) && String(seconds) === value.trim()) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
    return null;
}

export function retryDelayMs(attempt: number, policy: RetryPolicy, retryAfterMs: number | null, random = Math.random): number {
    if (retryAfterMs !== null) return Math.min(retryAfterMs, policy.maxDelayMs);
    const exponential = policy.baseDelayMs * Math.pow(2, attempt);
    const jitter = exponential * policy.jitterRatio * random();
    return Math.min(policy.maxDelayMs, Math.round(exponential + jitter));
}

export interface RetryResult {
    response: Response;
    attempts: number;
}

/**
 * Retries only transient failures and never sleeps past the total budget.
 * The response is returned, not parsed: callers keep their own decoding.
 */
export async function retryFetch(
    url: string,
    init: RequestInit,
    policy: RetryPolicy = DEFAULT_RETRY_POLICY,
    fetchImpl: typeof fetch = fetch,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<RetryResult> {
    const started = Date.now();
    let last: Response | null = null;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < policy.maxAttempts; attempt++) {
        if (Date.now() - started > policy.totalBudgetMs) break;
        try {
            const res = await fetchImpl(url, init);
            if (!isRetryableStatus(res.status)) return { response: res, attempts: attempt + 1 };
            last = res;
            if (attempt === policy.maxAttempts - 1) return { response: res, attempts: attempt + 1 };
            const waitMs = retryDelayMs(attempt, policy, parseRetryAfter(res.headers.get('retry-after')));
            if (Date.now() - started + waitMs > policy.totalBudgetMs) return { response: res, attempts: attempt + 1 };
            await sleep(waitMs);
        } catch (err) {
            lastError = err as Error;
            if (attempt === policy.maxAttempts - 1) break;
            const waitMs = retryDelayMs(attempt, policy, null);
            if (Date.now() - started + waitMs > policy.totalBudgetMs) break;
            await sleep(waitMs);
        }
    }

    if (last) return { response: last, attempts: policy.maxAttempts };
    throw new LLMClientError(
        `LLM request failed: ${redactText(lastError?.message ?? 'no response')}`,
        { retryable: true }
    );
}

/** Posts a chat completion through the unified transport and returns its text. */
export async function executeChat(
    config: LLMProviderConfig,
    messages: ChatMessage[],
    options: ChatOptions = {},
): Promise<string> {
    if (config.configError) {
        throw new LLMClientError(`LLM configuration invalid: ${config.configError}`, { provider: config.provider });
    }
    let effectiveConfig = config;
    if (config.transport === 'codex-responses') {
        const fresh = await ensureFreshSubscriptionTokens();
        if (fresh) effectiveConfig = { ...config, apiKey: fresh.accessToken, accountId: fresh.accountId };
    }
    if (config.provider === 'xai-oauth' || config.provider === 'minimax-oauth') {
        const fresh = await getValidDeviceToken(config.provider as 'xai-oauth' | 'minimax-oauth');
        if (fresh) effectiveConfig = { ...effectiveConfig, apiKey: fresh.accessToken };
    }
    if (config.provider === 'qwen-oauth') {
        const fresh = await ensureFreshQwenTokens();
        if (fresh) effectiveConfig = { ...effectiveConfig, apiKey: fresh.accessToken };
    }
    if (config.provider === 'github-copilot' && config.apiKey) {
        const copilotToken = await ensureCopilotToken(config.apiKey);
        effectiveConfig = { ...effectiveConfig, apiKey: copilotToken };
    }
    const { url, init, extract } = buildChatRequest(effectiveConfig, messages, options);
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(options.retry ?? {}) };
    const timeoutMs = Math.min(options.timeoutMs ?? config.timeoutMs ?? 60_000, policy.totalBudgetMs);
    const withTimeout: RequestInit = { ...init, signal: AbortSignal.timeout(timeoutMs) };

    const { response, attempts } = await retryFetch(url, withTimeout, policy);
    if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new LLMClientError(
            `LLM API error (${config.provider}): ${response.status} ${response.statusText} — ${redactText(bodyText).slice(0, 200)}`,
            { status: response.status, provider: config.provider, retryable: isRetryableStatus(response.status) },
        );
    }
    if (capabilitiesFor(effectiveConfig).streaming) {
        const text = await foldSseStream(response);
        if (!text) throw new LLMClientError(`LLM API error (${config.provider}): empty completion`, { provider: config.provider });
        return text;
    }
    const data = await response.json().catch(() => null);
    if (data === null) {
        throw new LLMClientError(`LLM API error (${config.provider}): response was not JSON (after ${attempts} attempt(s))`, { provider: config.provider });
    }
    const text = extract(data);
    if (!text) throw new LLMClientError(`LLM API error (${config.provider}): empty completion`, { provider: config.provider });
    return text;
}

export interface HealthProbe { url: string; headers: Record<string, string>; method?: string; model?: string; }

/** The health check asks the provider's own model endpoint, with its own auth. */
export function describeHealthProbe(config: LLMProviderConfig): HealthProbe {
    const caps = capabilitiesFor(config);
    const base = trimBase(config.baseUrl);
    if (caps.format === 'gemini') {
        return { url: `${base}${caps.modelsPath}`, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey ?? '' } };
    }
    if (config.transport === 'codex-responses') {
        return { url: `${base}/models?client_version=1.0.0`, headers: authHeaders(config) };
    }
    if (config.provider === 'zai') {
        // Z.AI (api.z.ai/api/paas/v4) has no GET /models endpoint; a chat call
        // is the only way to prove the key and model work.
        return { url: `${base}/chat/completions`, headers: authHeaders(config), method: 'POST', model: config.modelName ?? '' };
    }
    return { url: `${base}${caps.modelsPath}`, headers: authHeaders(config) };
}
