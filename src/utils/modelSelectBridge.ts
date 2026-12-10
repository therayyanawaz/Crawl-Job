import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CODEX_BACKEND_URL, readSubscriptionTokens } from './subscriptionAuth.js';

export type AuthMode = 'api_key' | 'subscription' | 'none';
export type TransportMode = 'chat-completions' | 'responses' | 'codex-responses';

export interface LLMProviderConfig {
    provider: string;
    modelId: string;
    modelName: string;
    apiKey: string | null;
    /** How the credential is obtained: billed API key, ChatGPT subscription OAuth, or none (local). */
    authMode: AuthMode;
    /** Wire protocol: classic chat completions, the Responses API, or the Codex subscription backend. */
    transport: TransportMode;
    /** ChatGPT account id for subscription transports; null for API-key providers. */
    accountId: string | null;
    /** OpenAI reasoning effort for Responses transports; null elsewhere. */
    reasoningEffort: string | null;
    /**
     * Non-secret description of why this configuration cannot be used as-is
     * (unknown provider, missing credential for the selected provider, invalid
     * numeric limits). `null` means the configuration is usable.
     */
    configError?: string | null;
    baseUrl: string;
    apiFormat: 'openai' | 'anthropic' | 'ollama' | 'gemini';
    authHeader: string | null;
    extraHeaders: Record<string, string>;
    timeoutMs: number;
    temperature: number;
    maxTokens: number;
    fallback: LLMProviderConfig | null;
}

type ProviderConfigShape = Omit<
    LLMProviderConfig,
    'provider' | 'modelId' | 'modelName' | 'apiKey' | 'authMode' | 'transport' | 'accountId' | 'reasoningEffort' | 'timeoutMs' | 'temperature' | 'maxTokens' | 'fallback'
>;

const PROVIDER_MAP: Record<string, ProviderConfigShape> = {
    anthropic: {
        baseUrl: 'https://api.anthropic.com',
        apiFormat: 'anthropic',
        authHeader: 'x-api-key',
        extraHeaders: { 'anthropic-version': '2026-10-21' },
    },
    openai: {
        baseUrl: 'https://api.openai.com',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    // ChatGPT subscription (Plus/Pro/team) via device-code OAuth — no API key,
    // no per-token billing. The access token is refreshed automatically.
    'openai-codex': {
        baseUrl: CODEX_BACKEND_URL,
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: { originator: 'crawl-job' },
    },
    google: {
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiFormat: 'gemini',
        authHeader: null,
        extraHeaders: {},
    },
    zai: {
        // Z.AI international endpoint; the CN endpoint is https://open.bigmodel.cn/api/paas/v4
        baseUrl: 'https://api.z.ai/api/paas/v4',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    moonshot: {
        baseUrl: 'https://api.moonshot.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'kimi-coding': {
        baseUrl: 'https://api.moonshot.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    xai: {
        baseUrl: 'https://api.x.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    mistral: {
        baseUrl: 'https://api.mistral.ai/openai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    deepseek: {
        baseUrl: 'https://api.deepseek.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    minimax: {
        baseUrl: 'https://api.minimax.io/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    groq: {
        baseUrl: 'https://api.groq.com/openai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    cerebras: {
        baseUrl: 'https://api.cerebras.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {
            'HTTP-Referer': 'https://github.com/therayyanawaz/Crawl-Job',
            'X-Title': 'Crawl-Job',
        },
    },
    kilocode: {
        baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'github-copilot': {
        baseUrl: 'https://api.githubcopilot.com',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: { 'Copilot-Integration-Id': 'vscode-chat', 'Editor-Version': 'vscode/1.104.1', 'User-Agent': 'HermesAgent/1.0', 'Openai-Intent': 'conversation-edits', 'x-initiator': 'user' },
    },
    huggingface: {
        baseUrl: 'https://router.huggingface.co/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    ollama: {
        baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434',
        apiFormat: 'ollama',
        authHeader: null,
        extraHeaders: {},
    },
    lmstudio: {
        baseUrl: 'http://localhost:1234/v1',
        apiFormat: 'openai',
        authHeader: null,
        extraHeaders: {},
    },
    volcengine: {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    byteplus: {
        baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    synthetic: {
        baseUrl: 'https://api.synthetic.new/openai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    // Generic user-owned server. The shape is completed in buildConfig() from
    // CUSTOM_BASE_URL / CUSTOM_API_STYLE, so the defaults here are placeholders.
    custom: {
        baseUrl: '',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
};

/** Reads one custom-provider setting: process environment first, then the file. */
function pickCustomValue(name: string, envVars: Record<string, string>): string {
    return (process.env[name] ?? '').trim() || (envVars[name] ?? '').trim();
}

function isHttpUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * Documented configuration precedence for the LLM provider:
 *
 *   1. `MODEL_ID` in the process environment (explicit override, works with no
 *      `.env.modelselect` file at all).
 *   2. `MODEL_ID` in `.env.modelselect`.
 *   3. `ollama/$OLLAMA_MODEL` (or the built-in default) when neither is set.
 *
 * Secrets are resolved *only* by the selected provider's own variable
 * (`getEnvVarName`). A key that belongs to a different provider is never used,
 * so a stray `OPENAI_API_KEY` cannot be sent to Groq.
 */
export function loadLLMConfig(): LLMProviderConfig {
    const envFilePath = path.join(process.cwd(), '.env.modelselect');

    let fileVars: Record<string, string> = {};
    if (existsSync(envFilePath)) {
        fileVars = parseEnvFile(readFileSync(envFilePath, 'utf8'));
    }

    const explicitModelId = (process.env.MODEL_ID ?? '').trim();
    if (explicitModelId) {
        return buildConfig(explicitModelId, fileVars);
    }

    const fileModelId = (fileVars.MODEL_ID ?? '').trim();
    if (fileModelId) {
        return buildConfig(fileModelId, fileVars);
    }

    const ollamaModel = process.env.OLLAMA_MODEL ?? 'qwen3.5';
    return buildConfig(`ollama/${ollamaModel}`, {});
}

/** Reads a bounded numeric setting, falling back when the value is unusable. */
function readBoundedNumber(
    raw: string | undefined,
    fallback: number,
    min: number,
    max: number,
    label: string,
    warnings: string[]
): number {
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
        warnings.push(`${label}=${JSON.stringify(raw)} is outside [${min}, ${max}]; using ${fallback}`);
        return fallback;
    }
    return value;
}

function parseEnvFile(content: string): Record<string, string> {
    const result: Record<string, string> = {};

    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }

        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) {
            continue;
        }

        const key = trimmed.slice(0, eqIdx).trim();
        const value = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
        result[key] = value;
    }

    return result;
}

function buildConfig(fullModelId: string, envVars: Record<string, string>): LLMProviderConfig {
    const parts = fullModelId.split('/');
    const provider = parts[0] ?? 'ollama';
    const modelName = parts.slice(1).join('/') || 'llama3.3';

    const warnings: string[] = [];
    const providerDef = PROVIDER_MAP[provider];
    if (!providerDef) {
        // Never silently substitute a different provider: the operator asked
        // for something we cannot serve, and local inference may not exist.
        warnings.push(
            `unknown provider "${provider}" (known: ${Object.keys(PROVIDER_MAP).sort().join(', ')})`
        );
        return {
            provider,
            modelId: fullModelId,
            modelName,
            apiKey: null,
            authMode: 'api_key',
            transport: 'chat-completions',
            accountId: null,
            reasoningEffort: null,
            baseUrl: '',
            apiFormat: 'openai',
            authHeader: null,
            extraHeaders: {},
            timeoutMs: 120_000,
            temperature: 0,
            maxTokens: 4096,
            fallback: null,
            configError: warnings.join('; '),
        };
    }

    const providerEnvVar = getEnvVarName(provider);
    const isSubscription = provider === 'openai-codex';
    const isCustom = provider === 'custom';
    // A custom server may need no key at all (local gateways); the key stays
    // optional and is only sent when CUSTOM_API_KEY is set.
    const requiresApiKey = !isSubscription && !isCustom && (providerDef.authHeader !== null || providerDef.apiFormat === 'gemini');

    let apiFormat = providerDef.apiFormat;
    let authHeader = providerDef.authHeader;
    let extraHeaders = providerDef.extraHeaders;
    let effectiveModelName = modelName;
    let customBaseUrl = '';
    if (isCustom) {
        const rawBase = pickCustomValue('CUSTOM_BASE_URL', envVars);
        if (!rawBase) {
            warnings.push('missing CUSTOM_BASE_URL: set the base URL of your OpenAI- or Anthropic-compatible server');
        } else if (!isHttpUrl(rawBase)) {
            warnings.push('CUSTOM_BASE_URL is not a valid http(s) URL');
        } else {
            customBaseUrl = rawBase.replace(/\/+$/, '');
        }

        const rawStyle = pickCustomValue('CUSTOM_API_STYLE', envVars).toLowerCase() || 'openai';
        if (rawStyle === 'anthropic' || rawStyle === 'claude') {
            apiFormat = 'anthropic';
            authHeader = 'x-api-key';
            extraHeaders = { 'anthropic-version': '2023-06-01' };
        } else if (rawStyle === 'openai' || rawStyle === 'openai-compatible' || rawStyle === 'openai_compatible') {
            apiFormat = 'openai';
            authHeader = 'Authorization';
            extraHeaders = {};
        } else {
            warnings.push(`CUSTOM_API_STYLE "${rawStyle}" is not supported: use "openai" or "anthropic"`);
        }

        if (parts.length < 2) {
            effectiveModelName = pickCustomValue('CUSTOM_MODEL', envVars);
            if (!effectiveModelName) {
                warnings.push('missing model name: use MODEL_ID=custom/<model-name> or set CUSTOM_MODEL');
            }
        }
    }

    let apiKey: string | null = null;
    let accountId: string | null = null;
    if (isSubscription) {
        const tokens = readSubscriptionTokens();
        if (tokens) {
            apiKey = tokens.accessToken;
            accountId = tokens.accountId;
        } else {
            warnings.push('missing ChatGPT subscription sign-in: run `node model-select/dist/index.js login` (device code)');
        }
    } else if (requiresApiKey || isCustom) {
        // Only this provider's own variable — never another provider's key.
        const fromEnv = (process.env[providerEnvVar] ?? '').trim();
        const fromFile = (envVars[providerEnvVar] ?? '').trim();
        apiKey = fromEnv || fromFile || null;
        if (!apiKey && requiresApiKey) {
            warnings.push(`missing credential: set ${providerEnvVar}`);
        }
    }

    let baseUrl = providerDef.baseUrl;
    if (provider === 'ollama') {
        baseUrl = (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/+$/, '');
    }
    if (isCustom) {
        baseUrl = customBaseUrl;
    }

    // Hermes rule for Copilot: GPT-family models use /responses, Claude/Gemini use /chat/completions.
    const isCopilotGpt = provider === 'github-copilot' && /^gpt-/i.test(modelName);
    const transport: TransportMode = isSubscription
        ? 'codex-responses'
        : provider === 'openai' || isCopilotGpt
            ? 'responses'
            : 'chat-completions';
    const reasoningEffort = transport !== 'chat-completions'
        ? ((process.env.LLM_REASONING_EFFORT ?? '').trim() || null)
        : null;

    const baseConfig: LLMProviderConfig = {
        provider,
        modelId: fullModelId,
        modelName: effectiveModelName,
        apiKey,
        authMode: isSubscription ? 'subscription' : (requiresApiKey || (isCustom && apiKey !== null)) ? 'api_key' : 'none',
        transport,
        accountId,
        reasoningEffort,
        baseUrl,
        apiFormat,
        authHeader,
        extraHeaders,
        timeoutMs: readBoundedNumber(
            process.env.LLM_TIMEOUT_MS ?? process.env.OLLAMA_TIMEOUT_MS, 120_000, 1_000, 600_000,
            'LLM_TIMEOUT_MS', warnings),
        temperature: readBoundedNumber(
            process.env.LLM_TEMPERATURE ?? process.env.OLLAMA_TEMPERATURE, 0, 0, 2,
            'LLM_TEMPERATURE', warnings),
        maxTokens: Math.trunc(readBoundedNumber(
            process.env.LLM_MAX_TOKENS ?? process.env.OLLAMA_MAX_TOKENS, 4096, 1, 200_000,
            'LLM_MAX_TOKENS', warnings)),
        fallback: null,
        configError: warnings.length > 0 ? warnings.join('; ') : null,
    };

    const fallbackId = (envVars.FALLBACK_MODEL_ID ?? process.env.FALLBACK_MODEL_ID ?? '').trim();
    if (fallbackId && fallbackId !== fullModelId) {
        const fallback = buildConfig(fallbackId, envVars);
        fallback.fallback = null;
        baseConfig.fallback = fallback;
    }

    return baseConfig;
}

function getEnvVarName(provider: string): string {
    const map: Record<string, string> = {
        anthropic: 'ANTHROPIC_API_KEY',
        openai: 'OPENAI_API_KEY',
        'openai-codex': 'OPENAI_API_KEY',
        google: 'GEMINI_API_KEY',
        zai: 'ZAI_API_KEY',
        moonshot: 'MOONSHOT_API_KEY',
        'kimi-coding': 'MOONSHOT_API_KEY',
        xai: 'XAI_API_KEY',
        mistral: 'MISTRAL_API_KEY',
        deepseek: 'DEEPSEEK_API_KEY',
        minimax: 'MINIMAX_API_KEY',
        groq: 'GROQ_API_KEY',
        cerebras: 'CEREBRAS_API_KEY',
        openrouter: 'OPENROUTER_API_KEY',
        kilocode: 'KILOCODE_API_KEY',
        'github-copilot': 'GITHUB_TOKEN',
        huggingface: 'HF_TOKEN',
        volcengine: 'VOLCENGINE_API_KEY',
        byteplus: 'BYTEPLUS_API_KEY',
        synthetic: 'HF_TOKEN',
        custom: 'CUSTOM_API_KEY',
    };

    return map[provider] ?? `${provider.toUpperCase()}_API_KEY`;
}
