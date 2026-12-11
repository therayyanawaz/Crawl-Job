import { existsSync } from 'node:fs';
import path from 'node:path';
import { checkLLMHealth, setOllamaAvailable } from '../services/llmExtractor.js';
import { loadLLMConfig, type LLMProviderConfig } from './modelSelectBridge.js';

/**
 * Reports credential state without ever printing secret material. A provider
 * that does not require a key is reported as such; a provider that requires one
 * but has none is reported as `missing`, never `not required`.
 */
function describeKeyState(config: LLMProviderConfig): string {
    if (config.authMode === 'subscription') {
        if (config.apiKey) {
            return config.provider === 'openai-codex'
                ? `ChatGPT subscription${config.accountId ? ` (account ${config.accountId})` : ''}`
                : 'signed in (device-code OAuth)';
        }
        return config.provider === 'openai-codex'
            ? 'missing — run `node model-select/dist/index.js login`'
            : `missing — run \`node model-select/dist/index.js login ${config.provider}\``;
    }
    if (config.authHeader === null && config.apiFormat !== 'gemini') return 'not required';
    if (!config.apiKey) return 'missing';
    return `present (${config.apiKey.length} chars)`;
}

export async function initLLM(): Promise<void> {
    const envFilePath = path.join(process.cwd(), '.env.modelselect');
    const config = loadLLMConfig();

    if (existsSync(envFilePath)) {
        console.info(`[LLMSetup] ✅ Loaded model-select config: ${config.modelId}`);
    } else {
        console.warn('[LLMSetup] ⚠  No .env.modelselect found. Falling back to Ollama env vars.');
        console.warn('[LLMSetup]    Run: node model-select/dist/index.js export');
        console.warn('[LLMSetup]    Or:  npm run setup');
    }

    console.info(`[LLMSetup] Provider : ${config.provider}`);
    console.info(`[LLMSetup] Model    : ${config.modelId}`);
    console.info(`[LLMSetup] Format   : ${config.apiFormat}`);
    console.info(`[LLMSetup] Key      : ${describeKeyState(config)}`);
    if (config.configError) {
        console.warn(`[LLMSetup] ⚠  Configuration problem: ${config.configError}`);
    }

    const healthy = await checkLLMHealth(config);
    setOllamaAvailable(healthy);

    if (!healthy) {
        console.warn('[LLMSetup] ⚠  LLM provider not reachable. Extraction will fall back to selector-based parsing.');
    }
}
