export type AuthType = "api_key" | "oauth" | "none";

export interface ModelDefinition {
  id: string;
  label: string;
}

export interface ProviderDefinition {
  id: string;
  label: string;
  authType: AuthType;
  authEnvVar: string | null;
  authInstructions: string;
  models: ModelDefinition[];
}

export interface ProviderSection {
  title: string;
  providerIds: string[];
}

export const PROVIDERS: ProviderDefinition[] = [
  {
    id: "anthropic",
    label: "Anthropic (Claude)",
    authType: "api_key",
    authEnvVar: "ANTHROPIC_API_KEY",
    authInstructions: "Get your key at https://console.anthropic.com",
    models: [
      { id: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5 (Best for complex tasks)" },
      { id: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5 (Balanced, most popular)" },
      { id: "anthropic/claude-haiku-5-5", label: "Claude Haiku 5.5 (Fast, lightweight)" },
      { id: "anthropic/claude-fable-5-2", label: "Claude Fable 5.2 (Long-context)" }
    ]
  },
  {
    id: "openai",
    label: "OpenAI (GPT, API key)",
    authType: "api_key",
    authEnvVar: "OPENAI_API_KEY",
    authInstructions: "Get your key at https://platform.openai.com/api-keys — or use the ChatGPT subscription entry below for device-code sign-in.",
    models: [
      { id: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra (Frontier)" },
      { id: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra (Value)" },
      { id: "openai/gpt-6-luna", label: "GPT-6 Luna (Fastest)" }
    ]
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex (ChatGPT subscription, device code)",
    authType: "oauth",
    authEnvVar: null,
    authInstructions: "Run `model-select login` and enter the device code at https://auth.openai.com/codex/device — no API key needed.",
    models: [
      { id: "openai-codex/gpt-6.2-astra", label: "GPT-6.2 Astra (subscription)" },
      { id: "openai-codex/gpt-6.2-sol", label: "GPT-6.2 Sol (subscription)" },
      { id: "openai-codex/gpt-6.1-terra", label: "GPT-6.1 Terra (subscription)" },
      { id: "openai-codex/gpt-6-luna", label: "GPT-6 Luna (subscription)" }
    ]
  },
  {
    id: "google",
    label: "Google Gemini",
    authType: "api_key",
    authEnvVar: "GEMINI_API_KEY",
    authInstructions: "Get your key at https://aistudio.google.com/app/apikey",
    models: [
      { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash (GA)" },
      { id: "google/gemini-3.6-flash", label: "Gemini 3.6 Flash" },
      { id: "google/gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite (Fastest)" },
      { id: "google/gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview" }
    ]
  },
  {
    id: "zai",
    label: "Z.AI / GLM (Zhipu AI)",
    authType: "api_key",
    authEnvVar: "ZAI_API_KEY",
    authInstructions: "Get your key at https://api.z.ai",
    models: [
      { id: "zai/glm-5.4", label: "GLM-5.4 (Flagship)" },
      { id: "zai/glm-5", label: "GLM-5 (Reasoning & Code)" },
      { id: "zai/glm-4.7", label: "GLM-4.7 (Coding & Tool-calling)" },
      { id: "zai/glm-4.6", label: "GLM-4.6" },
      { id: "zai/glm-4.5-air", label: "GLM-4.5 Air (Lightweight)" }
    ]
  },
  {
    id: "moonshot",
    label: "Moonshot AI (Kimi)",
    authType: "api_key",
    authEnvVar: "MOONSHOT_API_KEY",
    authInstructions: "Get your key at https://platform.moonshot.ai",
    models: [
      { id: "moonshot/kimi-k3.1-pro", label: "Kimi K3.1 Pro (Flagship)" },
      { id: "moonshot/kimi-k3.1-pro-highspeed", label: "Kimi K3.1 Pro Highspeed" },
      { id: "moonshot/kimi-k3", label: "Kimi K3" }
    ]
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    authType: "api_key",
    authEnvVar: "XAI_API_KEY",
    authInstructions: "Get your key at https://console.x.ai",
    models: [
      { id: "xai/grok-4.7", label: "Grok 4.7" },
      { id: "xai/grok-4.6", label: "Grok 4.6" }
    ]
  },
  {
    id: "mistral",
    label: "Mistral",
    authType: "api_key",
    authEnvVar: "MISTRAL_API_KEY",
    authInstructions: "Get your key at https://console.mistral.ai",
    models: [
      { id: "mistral/mistral-large-latest", label: "Mistral Large (Latest)" },
      { id: "mistral/mistral-small-latest", label: "Mistral Small (Latest)" }
    ]
  },
  {
    id: "deepseek",
    label: "DeepSeek (via OpenRouter)",
    authType: "api_key",
    authEnvVar: "OPENROUTER_API_KEY",
    authInstructions: "Get your OpenRouter key at https://openrouter.ai/keys",
    models: [
      { id: "openrouter/deepseek/deepseek-r1-0528", label: "DeepSeek R1" },
      { id: "openrouter/deepseek/deepseek-chat", label: "DeepSeek V3 (deepseek-chat)" }
    ]
  },
  {
    id: "minimax",
    label: "MiniMax",
    authType: "api_key",
    authEnvVar: "MINIMAX_API_KEY",
    authInstructions: "Get your key at https://api.minimax.io",
    models: [
      { id: "minimax/MiniMax-M4", label: "MiniMax M4" },
      { id: "synthetic/syn:large:text", label: "Synthetic Large Text (rotates current best)" }
    ]
  },
  {
    id: "volcengine",
    label: "Volcano Engine / BytePlus (Doubao)",
    authType: "api_key",
    authEnvVar: "VOLCENGINE_API_KEY",
    authInstructions: "Get your key at https://console.volcengine.com",
    models: [
      { id: "volcengine/doubao-seed-2-0-lite-260428", label: "Doubao Seed 2.0 Lite" },
      { id: "volcengine/glm-5-2-260617", label: "GLM-5.2 (Volcano)" },
      { id: "volcengine/kimi-k3-1-pro-261024", label: "Kimi K3.1 Pro (Volcano)" },
      { id: "byteplus/dola-seed-2-1-turbo-260628", label: "BytePlus Dola Seed 2.1 Turbo" },
      { id: "byteplus/seed-2-0-lite-260428", label: "BytePlus Seed 2.0 Lite" },
      { id: "byteplus/glm-5-2-260617", label: "BytePlus GLM-5.2" }
    ]
  },
  {
    id: "groq",
    label: "Groq (Fast Inference)",
    authType: "api_key",
    authEnvVar: "GROQ_API_KEY",
    authInstructions: "Get your key at https://console.groq.com/keys",
    models: [
      { id: "groq/openai/gpt-oss-120b", label: "GPT-OSS 120B (Groq)" },
      { id: "groq/openai/gpt-oss-20b", label: "GPT-OSS 20B (Groq)" },
      { id: "groq/qwen/qwen3.8-27b", label: "Qwen3.8 27B (Groq, preview)" }
    ]
  },
  {
    id: "cerebras",
    label: "Cerebras (Fast Inference)",
    authType: "api_key",
    authEnvVar: "CEREBRAS_API_KEY",
    authInstructions: "Get your key at https://cloud.cerebras.ai",
    models: [
      { id: "cerebras/gpt-oss-120b", label: "GPT-OSS 120B (Cerebras)" },
      { id: "cerebras/qwen-3.8-27b", label: "Qwen 3.8 27B (Cerebras)" }
    ]
  },
  {
    id: "openrouter",
    label: "OpenRouter (Aggregator)",
    authType: "api_key",
    authEnvVar: "OPENROUTER_API_KEY",
    authInstructions: "Get your key at https://openrouter.ai/keys",
    models: [
      { id: "openrouter/anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5 (via OpenRouter)" },
      { id: "openrouter/google/gemini-3.8-flash", label: "Gemini 3.8 Flash (via OpenRouter)" },
      {
        id: "openrouter/meta-llama/llama-3.3-70b-instruct",
        label: "Llama 3.3 70B (via OpenRouter)"
      }
    ]
  },
  {
    id: "kilocode",
    label: "Kilo Gateway",
    authType: "api_key",
    authEnvVar: "KILOCODE_API_KEY",
    authInstructions: "Get your key at https://kilocode.ai",
    models: [
      { id: "kilocode/anthropic/claude-opus-5.5", label: "Claude Opus 5.5 (Kilo)" },
      { id: "kilocode/z-ai/glm-5:free", label: "GLM-5 Free (Kilo)" },
      { id: "kilocode/minimax/minimax-m3.1-flash", label: "MiniMax M3.1 Flash (Kilo)" },
      { id: "kilocode/google/gemini-3.8-flash", label: "Gemini 3.8 Flash (Kilo)" },
      { id: "kilocode/x-ai/grok-code-fast-1", label: "Grok Code Fast 1 (Kilo)" },
      { id: "kilocode/moonshotai/kimi-k2.5", label: "Kimi K2.5 (Kilo)" },
      { id: "kilocode/kilo-auto/free", label: "Auto Free — rotates free models (Kilo)" }
    ]
  },
  {
    id: "github_copilot",
    label: "GitHub Copilot",
    authType: "api_key",
    authEnvVar: "GITHUB_TOKEN",
    authInstructions: "Sign in with a GitHub token that has Copilot access: https://github.com/login/device or a PAT from https://github.com/settings/tokens — the app exchanges it for a Copilot token automatically.",
    models: [
      { id: "github-copilot/claude-sonnet-5.5", label: "Claude Sonnet 5.5 (Copilot)" },
      { id: "github-copilot/gpt-6.2-sol", label: "GPT-6.2 Sol (Copilot)" },
      { id: "github-copilot/gemini-3.8-flash", label: "Gemini 3.8 Flash (Copilot)" }
    ]
  },
  {
    id: "huggingface",
    label: "Hugging Face Inference",
    authType: "api_key",
    authEnvVar: "HF_TOKEN",
    authInstructions: "Get your token at https://huggingface.co/settings/tokens",
    models: [
      { id: "huggingface/deepseek-ai/DeepSeek-R1-0528", label: "DeepSeek R1 (HuggingFace)" }
    ]
  },
    {
    id: "custom",
    label: "Custom server (OpenAI or Anthropic style)",
    authType: "api_key",
    authEnvVar: "CUSTOM_API_KEY",
    authInstructions: "Enter the base URL of your own OpenAI- or Anthropic-compatible server. The key is optional for local servers.",
    models: [
      { id: "custom/manual", label: "Custom server — type or fetch a model name" }
    ]
  },
  {
    id: "ollama",
    label: "Ollama (Local, No API Key)",
    authType: "none",
    authEnvVar: null,
    authInstructions: "Install Ollama from https://ollama.ai and run `ollama serve`",
    models: [
      { id: "ollama/qwen3.5", label: "Qwen3.5 9B (Local, tools + vision)" },
      { id: "ollama/qwen3.5:27b", label: "Qwen3.5 27B (Local)" },
      { id: "ollama/qwen3.8:27b", label: "Qwen3.8 27B (Local)" },
      { id: "ollama/llama3.3", label: "Llama 3.3 (Local)" },
      { id: "ollama/gpt-oss", label: "GPT-OSS (Local)" },
      { id: "ollama/mistral", label: "Mistral (Local)" },
      { id: "ollama/deepseek-r1", label: "DeepSeek R1 (Local)" }
    ]
  },
  {
    id: "lmstudio",
    label: "LM Studio (Local, No API Key)",
    authType: "none",
    authEnvVar: null,
    authInstructions: "Download LM Studio from https://lmstudio.ai and start the local server",
    models: [
      { id: "lmstudio/minimax/minimax-m2", label: "MiniMax M2 (LM Studio)" },
      { id: "lmstudio/meta/llama-3.3-70b", label: "Llama 3.3 70B (LM Studio)" },
      { id: "lmstudio/qwen/qwen3.5-9b", label: "Qwen3.5 9B (LM Studio)" }
    ]
  }
];

export const PROVIDER_SECTIONS: ProviderSection[] = [
  {
    title: "── Cloud Providers ──",
    providerIds: [
      "anthropic",
      "openai",
      "openai-codex",
      "google",
      "zai",
      "moonshot",
      "xai",
      "mistral",
      "deepseek",
      "minimax",
      "volcengine"
    ]
  },
  {
    title: "── Fast Inference ──",
    providerIds: ["groq", "cerebras"]
  },
  {
    title: "── Aggregators & Gateways ──",
    providerIds: ["openrouter", "kilocode", "github_copilot", "huggingface"]
  },
  {
    title: "── Local (No Cost, No API Key) ──",
    providerIds: ["ollama", "lmstudio"]
  },
  {
    title: "── Your Own Server ──",
    providerIds: ["custom"]
  }
];

export function getProviderById(providerId: string): ProviderDefinition | undefined {
  return PROVIDERS.find((provider) => provider.id === providerId);
}

export function getModelById(providerId: string, modelId: string): ModelDefinition | undefined {
  return getProviderById(providerId)?.models.find((model) => model.id === modelId);
}
