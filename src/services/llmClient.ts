/**
 * W26 — one LLM transport for every provider.
 *
 * Before this file each client (jdEvaluator, llmExtractor) carried its own
 * fetch call, its own provider switch and its own idea of when to retry. That
 * is how a 401 got retried three times, how a Retry-After header was ignored
 * on one path and honoured on another, and how capabilities (system role,
 * output cap, auth style) drifted between them.
 *
 * The request shape is derived from the provider's declared apiFormat; every
 * caller goes through executeChat()/retryFetch(), so the retry policy is
 * stated once.
 */

import type { LLMProviderConfig } from '../utils/modelSelectBridge.js';
import { redactText } from '../utils/redact.js';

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
}

export function capabilitiesFor(config: LLMProviderConfig): LLMCapabilities {
    switch (config.apiFormat) {
        case 'anthropic':
            return { format: 'anthropic', label: 'Anthropic', chatPath: '/v1/messages', modelsPath: '/v1/models', supportsSystemRole: true, maxOutputTokens: 8192, auth: 'header' };
        case 'gemini':
            return { format: 'gemini', label: 'Gemini', chatPath: '', modelsPath: '/v1beta/models', supportsSystemRole: false, maxOutputTokens: 8192, auth: 'query' };
        case 'ollama':
            return { format: 'ollama', label: 'Ollama', chatPath: '/api/chat', modelsPath: '/api/tags', supportsSystemRole: true, maxOutputTokens: 8192, auth: 'none' };
        default:
            return { format: 'openai', label: 'OpenAI-compatible', chatPath: '/v1/chat/completions', modelsPath: '/v1/models', supportsSystemRole: true, maxOutputTokens: 8192, auth: 'bearer' };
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
    return headers;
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
        return {
            url: `${base}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
            init: {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: system ? `${system}\n\n${conversation.map((m) => m.content).join('\n')}` : conversation.map((m) => m.content).join('\n') }] }],
                    generationConfig: { temperature, maxOutputTokens: maxTokens },
                }),
            },
            extract: (data) => {
                const d = data as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
                return (d.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('\n').trim();
            },
        };
    }

    if (caps.format === 'anthropic') {
        return {
            url: `${base}${caps.chatPath}`,
            init: {
                method: 'POST',
                headers: authHeaders(config),
                body: JSON.stringify({
                    model: config.modelName,
                    system,
                    messages: conversation.map((m) => ({ role: m.role, content: m.content })),
                    max_tokens: maxTokens,
                    temperature,
                }),
            },
            extract: (data) => {
                const d = data as { content?: Array<{ type: string; text?: string }> };
                return (d.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').trim();
            },
        };
    }

    if (caps.format === 'ollama') {
        return {
            url: `${base}${caps.chatPath}`,
            init: {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: config.modelName,
                    messages,
                    options: { temperature, num_predict: maxTokens },
                    stream: false,
                }),
            },
            extract: (data) => {
                const d = data as { message?: { content?: string } };
                return (d.message?.content ?? '').trim();
            },
        };
    }

    return {
        url: `${base}${caps.chatPath}`,
        init: {
            method: 'POST',
            headers: authHeaders(config),
            body: JSON.stringify({
                model: config.modelName,
                messages,
                temperature,
                max_tokens: maxTokens,
                stream: false,
            }),
        },
        extract: (data) => {
            const d = data as { choices?: Array<{ message?: { content?: string } }> };
            return (d.choices?.[0]?.message?.content ?? '').trim();
        },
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
    const { url, init, extract } = buildChatRequest(config, messages, options);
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
    const data = await response.json().catch(() => null);
    if (data === null) {
        throw new LLMClientError(`LLM API error (${config.provider}): response was not JSON (after ${attempts} attempt(s))`, { provider: config.provider });
    }
    const text = extract(data);
    if (!text) throw new LLMClientError(`LLM API error (${config.provider}): empty completion`, { provider: config.provider });
    return text;
}

export interface HealthProbe { url: string; headers: Record<string, string>; }

/** The health check asks the provider's own model endpoint, with its own auth. */
export function describeHealthProbe(config: LLMProviderConfig): HealthProbe {
    const caps = capabilitiesFor(config);
    const base = trimBase(config.baseUrl);
    if (caps.format === 'gemini') {
        return { url: `${base}${caps.modelsPath}?key=${encodeURIComponent(config.apiKey ?? '')}`, headers: { 'Content-Type': 'application/json' } };
    }
    return { url: `${base}${caps.modelsPath}`, headers: authHeaders(config) };
}
