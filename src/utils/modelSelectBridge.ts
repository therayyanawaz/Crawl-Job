import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CODEX_BACKEND_URL, readSubscriptionTokens } from './subscriptionAuth.js';
import { readDeviceTokens } from './deviceOAuthAuth.js';
import { readQwenCliTokens, QWEN_BASE_URL, QWEN_OAUTH_DISCONTINUED } from './qwenAuth.js';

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
        baseUrl: 'https://api.minimax.io/anthropic',
        apiFormat: 'anthropic',
        authHeader: 'x-api-key',
        extraHeaders: { 'anthropic-version': '2023-06-01' },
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
        baseUrl: 'https://api.kilo.ai/api/gateway',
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
    // Hermes catalog providers with an HTTP route (base URLs and key env
    // vars from plugins/model-providers; see model-select providerRoutes).
    // Non-HTTP transports (bedrock AWS SDK, vertex ADC, moa) stay
    // catalog-only and fail closed; device-code OAuth providers carry
    // tokens in storage/llm-device-oauth.json (see deviceOAuthAuth).
    'kimi-coding-cn': {
        baseUrl: 'https://api.moonshot.cn/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'minimax-cn': {
        baseUrl: 'https://api.minimaxi.com/anthropic',
        apiFormat: 'anthropic',
        authHeader: 'x-api-key',
        extraHeaders: { 'anthropic-version': '2023-06-01' },
    },
    'alibaba': {
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'alibaba-cn': {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'alibaba-token-plan': {
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'alibaba-token-plan-cn': {
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'alibaba-coding-plan': {
        baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'alibaba-coding-plan-cn': {
        baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'xiaomi': {
        baseUrl: 'https://api.xiaomimimo.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'tencent-tokenhub': {
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'tencent-tokenplan': {
        baseUrl: 'https://api.lkeap.cloud.tencent.com/plan/anthropic',
        apiFormat: 'anthropic',
        authHeader: 'x-api-key',
        extraHeaders: { 'anthropic-version': '2023-06-01' },
    },
    'nvidia': {
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'arcee': {
        baseUrl: 'https://api.arcee.ai/api/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'gmi': {
        baseUrl: 'https://api.gmi-serving.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'novita': {
        baseUrl: 'https://api.novita.ai/openai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'fireworks': {
        baseUrl: 'https://api.fireworks.ai/inference/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'deepinfra': {
        baseUrl: 'https://api.deepinfra.com/v1/openai',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'opencode-zen': {
        baseUrl: 'https://opencode.ai/zen/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'opencode-go': {
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'ai-gateway': {
        baseUrl: 'https://ai-gateway.vercel.sh/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'ollama-cloud': {
        baseUrl: 'https://ollama.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'stepfun': {
        baseUrl: 'https://api.stepfun.ai/step_plan/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'actual': {
        baseUrl: 'https://api.actual.inc/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'commandcode': {
        baseUrl: 'https://api.commandcode.ai/provider/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'commandcode-anthropic': {
        baseUrl: 'https://api.commandcode.ai/provider/v1',
        apiFormat: 'anthropic',
        authHeader: 'x-api-key',
        extraHeaders: { 'anthropic-version': '2023-06-01' },
    },
    'meta-ai': {
        baseUrl: 'https://api.meta.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'router': {
        baseUrl: 'https://api.router.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'upstage': {
        baseUrl: 'https://api.upstage.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'nebius-token-factory': {
        baseUrl: 'https://api.tokenfactory.nebius.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'xai-oauth': {
        baseUrl: 'https://cli-chat-proxy.grok.com/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {
            'X-XAI-Token-Auth': 'xai-grok-cli',
            'x-authenticateresponse': 'authenticate-response',
            'x-grok-client-mode': 'headless',
            'x-grok-client-version': '1.0.67',
            'x-grok-client-identifier': 'grok-shell',
        },
    },
    'minimax-oauth': {
        baseUrl: 'https://api.minimax.io/anthropic',
        apiFormat: 'anthropic',
        authHeader: 'x-api-key',
        extraHeaders: { 'anthropic-version': '2023-06-01' },
    },
    'qwen-oauth': {
        baseUrl: 'https://portal.qwen.ai/v1',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'azure-foundry': {
        baseUrl: '',
        apiFormat: 'openai',
        authHeader: 'Authorization',
        extraHeaders: {},
    },
    'bedrock': { baseUrl: '', apiFormat: 'openai', authHeader: null, extraHeaders: {} },
    'vertex': { baseUrl: '', apiFormat: 'openai', authHeader: null, extraHeaders: {} },
    'moa': { baseUrl: '', apiFormat: 'openai', authHeader: null, extraHeaders: {} },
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
    const isDeviceOauth = provider === 'xai-oauth' || provider === 'minimax-oauth';
    const isQwenOauth = provider === 'qwen-oauth';
    const isAzureFoundry = provider === 'azure-foundry';
    const isCustom = provider === 'custom';
    // Catalog-only Hermes providers (non-HTTP transports): fail closed.
    // Azure Foundry completes its placeholder base URL below.
    if (!providerDef.baseUrl && !isCustom && !isAzureFoundry) {
        warnings.push(`provider "${provider}" is catalog-only in this project (no HTTP route); choose another provider`);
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
    // A custom server may need no key at all (local gateways); the key stays
    // optional and is only sent when CUSTOM_API_KEY is set.
    const requiresApiKey = !isSubscription && !isDeviceOauth && !isQwenOauth && !isCustom && (providerDef.authHeader !== null || providerDef.apiFormat === 'gemini');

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

    if (isAzureFoundry) {
        const rawAzureBase = (process.env.AZURE_FOUNDRY_BASE_URL ?? '').trim() || (envVars.AZURE_FOUNDRY_BASE_URL ?? '').trim();
        if (!rawAzureBase) {
            warnings.push('missing AZURE_FOUNDRY_BASE_URL: set your Azure Foundry endpoint (for example https://<resource>.services.ai.azure.com/openai/v1)');
        } else if (!isHttpUrl(rawAzureBase)) {
            warnings.push('AZURE_FOUNDRY_BASE_URL is not a valid http(s) URL');
        } else {
            customBaseUrl = rawAzureBase.replace(/\/+$/, '');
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
    } else if (isDeviceOauth) {
        const device = readDeviceTokens(provider as 'xai-oauth' | 'minimax-oauth');
        if (device && (device.expiresAt === 0 || device.expiresAt > Date.now())) {
            apiKey = device.accessToken;
        } else if (device) {
            warnings.push(`expired ${provider} sign-in: run \`node model-select/dist/index.js login ${provider}\` (device code)`);
        } else {
            warnings.push(`missing ${provider} sign-in: run \`node model-select/dist/index.js login ${provider}\` (device code)`);
        }
    } else if (isQwenOauth) {
        const qwen = readQwenCliTokens();
        if (qwen && (qwen.expiresAt === 0 || qwen.expiresAt > Date.now())) {
            apiKey = qwen.accessToken;
        } else {
            warnings.push(`missing Qwen CLI sign-in: ${QWEN_OAUTH_DISCONTINUED}`);
        }
    } else if (requiresApiKey || isCustom || isAzureFoundry) {
        // Only this provider's own variable — never another provider's key.
        const fromEnv = (process.env[providerEnvVar] ?? '').trim();
        const fromFile = (envVars[providerEnvVar] ?? '').trim();
        // Z.AI also publishes the key as ZAI_API_KEY (the setup writes GLM_API_KEY).
        const alias = provider === 'zai' ? ((process.env.ZAI_API_KEY ?? '').trim() || (envVars.ZAI_API_KEY ?? '').trim()) : '';
        apiKey = fromEnv || fromFile || alias || null;
        if (!apiKey && requiresApiKey) {
            warnings.push(`missing credential: set ${providerEnvVar}`);
        }
    }

    let baseUrl = providerDef.baseUrl;
    if (provider === 'ollama') {
        baseUrl = (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/+$/, '');
    }
    if (isCustom || isAzureFoundry) {
        baseUrl = customBaseUrl;
    }
    if (isQwenOauth) {
        const qwenBase = (process.env.HERMES_QWEN_BASE_URL ?? '').trim().replace(/\/+$/, '');
        baseUrl = qwenBase || QWEN_BASE_URL;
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
        authMode: isSubscription || isDeviceOauth || isQwenOauth ? 'subscription' : (requiresApiKey || isAzureFoundry || (isCustom && apiKey !== null)) ? 'api_key' : 'none',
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
        zai: 'GLM_API_KEY',
        moonshot: 'MOONSHOT_API_KEY',
        'kimi-coding': 'KIMI_CODING_API_KEY',
        'kimi-coding-cn': 'KIMI_CN_API_KEY',
        'minimax-cn': 'MINIMAX_CN_API_KEY',
        alibaba: 'DASHSCOPE_API_KEY',
        'alibaba-cn': 'DASHSCOPE_API_KEY',
        'alibaba-token-plan': 'ALIBABA_TOKEN_PLAN_API_KEY',
        'alibaba-token-plan-cn': 'ALIBABA_TOKEN_PLAN_CN_API_KEY',
        'alibaba-coding-plan': 'ALIBABA_CODING_PLAN_API_KEY',
        'alibaba-coding-plan-cn': 'ALIBABA_CODING_PLAN_CN_API_KEY',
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
        'azure-foundry': 'AZURE_FOUNDRY_API_KEY',
        novita: 'NOVITA_API_KEY',
        gmi: 'GMI_API_KEY',
        deepinfra: 'DEEPINFRA_API_KEY',
        fireworks: 'FIREWORKS_API_KEY',
        nvidia: 'NVIDIA_API_KEY',
        arcee: 'ARCEEAI_API_KEY',
        stepfun: 'STEPFUN_API_KEY',
        xiaomi: 'XIAOMI_API_KEY',
        'tencent-tokenhub': 'TOKENHUB_API_KEY',
        'tencent-tokenplan': 'TENCENT_TOKENPLAN_API_KEY',
        'opencode-zen': 'OPENCODE_ZEN_API_KEY',
        'opencode-go': 'OPENCODE_GO_API_KEY',
        'ai-gateway': 'AI_GATEWAY_API_KEY',
        'ollama-cloud': 'OLLAMA_API_KEY',
        actual: 'ACTUAL_API_KEY',
        commandcode: 'COMMANDCODE_API_KEY',
        'commandcode-anthropic': 'COMMANDCODE_API_KEY',
        'meta-ai': 'MODEL_API_KEY',
        router: 'RAMP_ROUTER_API_KEY',
        upstage: 'UPSTAGE_API_KEY',
        'nebius-token-factory': 'NEBIUS_API_KEY',
        custom: 'CUSTOM_API_KEY',
    };

    return map[provider] ?? `${provider.toUpperCase()}_API_KEY`;
}
