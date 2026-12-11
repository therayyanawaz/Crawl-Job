// Provider/model catalog data (data only — no network). Kept under the
// license in LICENSE-HERMES.md next to this file.

export interface HermesModelDescription {
  id: string;
  description: string;
}

export interface HermesCanonicalProvider {
  slug: string;
  label: string;
  tui_desc: string;
}

export interface HermesProviderGroup {
  label: string;
  description: string;
  members: string[];
}

export interface HermesProviderProfile {
  name: string;
  display_name?: string;
  description?: string;
  signup_url?: string;
  base_url?: string;
  models_url?: string;
  auth_type?: string;
  api_mode?: string;
  default_aux_model?: string;
  hostname?: string;
  aliases?: string[];
  env_vars?: string[];
  fallback_models?: string[];
  static_models?: string[];
  catalog_aliases?: string[];
  secret_env_vars?: string[];
  hidden?: boolean;
  supports_vision?: boolean;
  supports_vision_tool_messages?: boolean;
  supports_prompt_cache_key?: boolean;
  supports_model_listing?: boolean;
  supports_health_check?: boolean;
  aggregator?: boolean;
  single_use_refresh_token?: boolean;
  picker_after?: string;
  picker_group?: { id: string; label: string; description: string };
}

// Curated per-provider model lists (Hermes `_PROVIDER_MODELS`), keyed by
// Hermes provider slug. Bare ids are stored exactly as Hermes stores them.
export const HERMES_PROVIDER_MODELS: Record<string, string[]> = {
  "moa": [
    "default"
  ],
  "openai-api": [
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.1-sol",
    "gpt-6.1-sol-pro",
    "gpt-6-sol",
    "gpt-6-sol-pro",
    "gpt-6-luna",
    "gpt-6-luna-pro",
    "gpt-5.6-sol",
    "gpt-5.6-sol-pro",
    "gpt-5.6-terra",
    "gpt-5.6-terra-pro",
    "gpt-5.6-luna",
    "gpt-5.6-luna-pro",
    "gpt-5.5",
    "gpt-5.5-pro",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5-mini",
    "gpt-5.3-codex",
    "gpt-4.1",
    "gpt-4o",
    "gpt-4o-mini"
  ],
  "zai": [
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.2",
    "glm-5.1",
    "glm-5",
    "glm-5v-turbo",
    "glm-5-turbo",
    "glm-4.7",
    "glm-4.5",
    "glm-4.5-flash"
  ],
  "nvidia": [
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "nvidia/nemotron-3-ultra-550b-a55b",
    "nvidia/nemotron-3-super-120b-a12b",
    "nvidia/nemotron-3.5-lightning-30b-a3b",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    "z-ai/glm-5.3",
    "z-ai/glm-5.2",
    "moonshotai/kimi-k2.6",
    "minimaxai/minimax-m3"
  ],
  "kimi-coding": [
    "kimi-k3",
    "kimi-k2.7-code",
    "kimi-k2.6",
    "kimi-k2.5",
    "kimi-for-coding",
    "kimi-for-coding-highspeed",
    "kimi-k2-thinking",
    "kimi-k2-thinking-turbo",
    "kimi-k2-turbo-preview",
    "kimi-k2-0905-preview"
  ],
  "kimi-coding-cn": [
    "kimi-k3",
    "kimi-k2.7-code",
    "kimi-k2.7-code-highspeed",
    "kimi-k2.6",
    "kimi-k2.5",
    "kimi-k2-thinking",
    "kimi-k2-turbo-preview",
    "kimi-k2-0905-preview"
  ],
  "stepfun": [
    "step-3.7-flash",
    "step-3.5-flash",
    "step-3.5-flash-2603"
  ],
  "moonshot": [
    "kimi-k3",
    "kimi-k2.6",
    "kimi-k2.5",
    "kimi-k2-thinking",
    "kimi-k2-turbo-preview",
    "kimi-k2-0905-preview"
  ],
  "minimax-oauth": [
    "MiniMax-M4",
    "MiniMax-M3",
    "MiniMax-M3.1-Flash",
    "MiniMax-M2.7",
    "MiniMax-M2.7-highspeed"
  ],
  "anthropic": [
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-5",
    "claude-sonnet-5",
    "claude-haiku-5-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-opus-4-5-20251101",
    "claude-sonnet-4-5-20250929",
    "claude-opus-4-20250514",
    "claude-sonnet-4-20250514",
    "claude-haiku-4-5-20251001"
  ],
  "deepseek": [
    "deepseek-flash",
    "deepseek-v4-pro"
  ],
  "xiaomi": [
    "mimo-v2.6-pro",
    "mimo-v2.6-flash",
    "mimo-v2.6-pro-ultraspeed",
    "mimo-v2.5-pro",
    "mimo-v2.5",
    "mimo-v2-pro",
    "mimo-v2-omni",
    "mimo-v2-flash"
  ],
  "arcee": [
    "trinity-large-thinking",
    "trinity-large-preview",
    "trinity-mini"
  ],
  "gmi": [
    "zai-org/GLM-5.1-FP8",
    "deepseek-ai/DeepSeek-V3.2",
    "moonshotai/Kimi-K2.5",
    "google/gemini-3.1-flash-lite-preview",
    "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet-4.6",
    "openai/gpt-5.4"
  ],
  "opencode-zen": [
    "x-preview-f-free",
    "kimi-k3",
    "kimi-k2.5",
    "kimi-k2.6",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.5-pro",
    "gpt-5.4-pro",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.3-codex",
    "gpt-5.3-codex-spark",
    "gpt-5.2",
    "gpt-5.2-codex",
    "gpt-5.1",
    "gpt-5.1-codex",
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-mini",
    "gpt-5",
    "gpt-5-codex",
    "gpt-5-nano",
    "claude-fable-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-opus-4-5",
    "claude-sonnet-4-6",
    "claude-sonnet-4-5",
    "claude-sonnet-4",
    "claude-haiku-4-5",
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-pro",
    "gemini-3-flash",
    "grok-4.6",
    "grok-4.5",
    "grok-build-0.1",
    "muse-spark-1.2",
    "minimax-m3",
    "minimax-m2.7",
    "minimax-m2.5",
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.2",
    "glm-5.1",
    "glm-5",
    "kimi-k2.7-code",
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "qwen3.6-plus",
    "qwen3.5-plus",
    "big-pickle",
    "mimo-v2.5-free",
    "nemotron-3-ultra-free",
    "nemotron-3.5-lightning-free",
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free"
  ],
  "opencode-go": [
    "kimi-k3",
    "kimi-k2.7-code",
    "kimi-k2.6",
    "kimi-k2.5",
    "gpt-5.6-luna",
    "grok-4.5",
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.2",
    "glm-5.1",
    "glm-5",
    "mimo-v2.5-pro",
    "mimo-v2.5",
    "mimo-v2-pro",
    "mimo-v2-omni",
    "minimax-m3",
    "minimax-m2.7",
    "minimax-m2.5",
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "qwen3.8-max",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.5-plus",
    "hy3",
    "hy3-preview",
    "muse-spark-1.2-contributor",
    "muse-spark-1.3-contributor"
  ],
  "kilocode": [
    "anthropic/claude-opus-4.6",
    "anthropic/claude-sonnet-4.6",
    "openai/gpt-5.4",
    "google/gemini-3-pro-preview",
    "google/gemini-3-flash-preview"
  ],
  "huggingface": [
    "moonshotai/Kimi-K2.5",
    "Qwen/Qwen3.5-397B-A17B",
    "Qwen/Qwen3.5-35B-A3B",
    "deepseek-ai/DeepSeek-V3.2",
    "MiniMaxAI/MiniMax-M2.5",
    "zai-org/GLM-5",
    "XiaomiMiMo/MiMo-V2-Flash",
    "moonshotai/Kimi-K2-Thinking",
    "moonshotai/Kimi-K2.6"
  ],
  "bedrock": [
    "us.anthropic.claude-sonnet-5",
    "us.anthropic.claude-opus-5-5",
    "us.anthropic.claude-sonnet-4-6",
    "us.anthropic.claude-opus-4-6-v1",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "openai.gpt-6-astra",
    "openai.gpt-6.1-sol",
    "openai.gpt-6.1-terra",
    "openai.gpt-6-sol",
    "openai.gpt-6-luna",
    "openai.gpt-5.5",
    "openai.gpt-5.6-sol",
    "openai.gpt-5.6-terra",
    "openai.gpt-5.6-luna",
    "openai.gpt-5.4",
    "us.amazon.nova-pro-v1:0",
    "us.amazon.nova-lite-v1:0",
    "us.amazon.nova-micro-v1:0",
    "deepseek.v3.2",
    "us.meta.llama4-maverick-17b-instruct-v1:0",
    "us.meta.llama4-scout-17b-instruct-v1:0"
  ],
  "azure-foundry": [],
  "vertex": [
    "google/gemini-3.8-flash",
    "google/gemini-4-neon",
    "google/gemini-4-hydrogen",
    "google/gemini-4-carbon",
    "google/gemini-4-argon",
    "google/gemini-3.7-flash",
    "google/gemini-3.1-pro-preview",
    "google/gemini-3-pro-preview",
    "google/gemini-3.6-flash",
    "google/gemini-3.5-flash",
    "google/gemini-3.5-flash-lite",
    "google/gemini-3-flash-preview",
    "google/gemini-3.1-flash-lite-preview",
    "google/gemini-3.1-flash-lite"
  ],
  "novita": [
    "moonshotai/kimi-k2.5",
    "minimax/minimax-m2.7",
    "zai-org/glm-5",
    "deepseek/deepseek-v3-0324",
    "deepseek/deepseek-r1-0528",
    "qwen/qwen3-235b-a22b-fp8"
  ],
  "openai": [
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5-mini",
    "gpt-5.3-codex",
    "gpt-5.2-codex",
    "gpt-4.1",
    "gpt-4o",
    "gpt-4o-mini"
  ],
  "minimax": [
    "MiniMax-M4",
    "MiniMax-M3",
    "MiniMax-M3.1-Flash",
    "MiniMax-M2.7",
    "MiniMax-M2.5",
    "MiniMax-M2.1",
    "MiniMax-M2"
  ],
  "minimax-cn": [
    "MiniMax-M4",
    "MiniMax-M3",
    "MiniMax-M3.1-Flash",
    "MiniMax-M2.7",
    "MiniMax-M2.5",
    "MiniMax-M2.1",
    "MiniMax-M2"
  ],
  "tencent-tokenhub": [
    "hy4-preview",
    "hy3",
    "hy3-preview"
  ],
  "tencent-tokenplan": [
    "hy4-preview",
    "hy3",
    "hy3-preview"
  ],
  "alibaba": [
    "qwen3.8-max",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "kimi-k2.5",
    "qwen3.5-plus",
    "qwen3-coder-plus",
    "qwen3-coder-next",
    "glm-5.2",
    "glm-5",
    "glm-4.7",
    "deepseek-v4-pro",
    "deepseek-v4-flash-0731",
    "MiniMax-M2.5"
  ],
  "alibaba-cn": [
    "qwen3.8-max",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "kimi-k2.5",
    "qwen3.5-plus",
    "qwen3-coder-plus",
    "qwen3-coder-next",
    "glm-5.2",
    "glm-5",
    "glm-4.7",
    "deepseek-v4-pro",
    "deepseek-v4-flash-0731",
    "MiniMax-M2.5"
  ],
  "alibaba-coding-plan": [
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.5-plus",
    "qwen3-max-2026-01-23",
    "qwen3-coder-plus",
    "qwen3-coder-next",
    "kimi-k2.5",
    "glm-5",
    "glm-4.7",
    "MiniMax-M2.5"
  ],
  "alibaba-coding-plan-cn": [
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.5-plus",
    "qwen3-max-2026-01-23",
    "qwen3-coder-plus",
    "qwen3-coder-next",
    "kimi-k2.5",
    "glm-5",
    "glm-4.7",
    "MiniMax-M2.5"
  ],
  "alibaba-token-plan": [
    "qwen3.8-max-0902",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "deepseek-v3.2",
    "kimi-k2.7-code",
    "kimi-k2.6",
    "kimi-k2.5",
    "glm-5.2",
    "glm-5.1",
    "glm-5"
  ],
  "alibaba-token-plan-cn": [
    "qwen3.8-max-0902",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "deepseek-v3.2",
    "kimi-k2.7-code",
    "kimi-k2.6",
    "kimi-k2.5",
    "glm-5.2",
    "glm-5.1",
    "glm-5"
  ],
  "ai-gateway": [
    "moonshotai/kimi-k2.6",
    "alibaba/qwen3.6-plus",
    "zai/glm-5.1",
    "minimax/minimax-m2.7",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-opus-4.7",
    "anthropic/claude-opus-4.6",
    "anthropic/claude-haiku-4.5",
    "openai/gpt-5.4",
    "openai/gpt-5.4-mini",
    "openai/gpt-5.3-codex",
    "google/gemini-3.1-pro-preview",
    "google/gemini-3-flash",
    "google/gemini-3.1-flash-lite-preview",
    "xai/grok-4.20-reasoning"
  ],
  "xai": [
    "grok-4.6",
    "grok-composer-2.5-fast",
    "grok-build-0.1",
    "grok-4.5",
    "grok-4.3",
    "grok-4.20-0309-reasoning",
    "grok-4.20-0309-non-reasoning",
    "grok-4.20-multi-agent-0309"
  ],
  "xai-oauth": [
    "grok-4.6",
    "grok-composer-2.5-fast",
    "grok-build-0.1",
    "grok-4.5",
    "grok-4.3",
    "grok-4.20-0309-reasoning",
    "grok-4.20-0309-non-reasoning",
    "grok-4.20-multi-agent-0309"
  ],
  "openai-codex": [
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna"
  ],
  "openrouter": [
    "anthropic/claude-fable-5.2",
    "anthropic/claude-opus-5.5",
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-haiku-5.5",
    "openai/gpt-6.2-astra",
    "openai/gpt-6.2-astra-pro",
    "openai/gpt-6.2-sol",
    "openai/gpt-6.2-sol-pro",
    "openai/gpt-6.1-terra",
    "openai/gpt-6-luna",
    "openai/gpt-6-luna-pro",
    "openai/gpt-5.5",
    "openai/gpt-5.5-pro",
    "openai/gpt-5.4-mini",
    "google/gemini-4-neon",
    "google/gemini-4-hydrogen",
    "google/gemini-4-carbon",
    "google/gemini-4-argon",
    "google/gemini-3.8-flash",
    "x-ai/grok-4.7",
    "deepseek/deepseek-v4-pro",
    "deepseek/deepseek-v4-pro-0813",
    "deepseek/deepseek-v4.1-flash",
    "deepseek/deepseek-v4.1-flash-1017",
    "qwen/qwen3.8-max-0902",
    "qwen/qwen3.8-flash",
    "moonshotai/kimi-k3",
    "minimax/minimax-m3",
    "z-ai/glm-5.3",
    "z-ai/glm-5.3-flash",
    "z-ai/glm-5.3-flashx",
    "xiaomi/mimo-v2.6-pro",
    "xiaomi/mimo-v2.6-flash",
    "xiaomi/mimo-v2.6-pro-ultraspeed",
    "tencent/hy4-preview",
    "stepfun/step-3.7-flash",
    "nvidia/nemotron-3-super-120b-a12b",
    "meta/muse-spark-1.3",
    "meta/muse-spark-1.3-contributor",
    "sakana/fugu-ultra",
    "upstage/solar-pro4",
    "amazon/ergo-1.0",
    "openrouter/pareto-code",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "nvidia/nemotron-3.5-lightning:free"
  ]
};

// Fallback OpenRouter snapshot as (model_id, description) pairs.
export const HERMES_OPENROUTER_MODELS: HermesModelDescription[] = [
  {
    "id": "anthropic/claude-fable-5.2",
    "description": ""
  },
  {
    "id": "anthropic/claude-opus-5.5",
    "description": ""
  },
  {
    "id": "anthropic/claude-sonnet-5.5",
    "description": ""
  },
  {
    "id": "anthropic/claude-haiku-5.5",
    "description": ""
  },
  {
    "id": "openai/gpt-6.2-astra",
    "description": ""
  },
  {
    "id": "openai/gpt-6.2-astra-pro",
    "description": ""
  },
  {
    "id": "openai/gpt-6.2-sol",
    "description": ""
  },
  {
    "id": "openai/gpt-6.2-sol-pro",
    "description": ""
  },
  {
    "id": "openai/gpt-6.1-terra",
    "description": ""
  },
  {
    "id": "openai/gpt-6-luna",
    "description": ""
  },
  {
    "id": "openai/gpt-6-luna-pro",
    "description": ""
  },
  {
    "id": "openai/gpt-5.5",
    "description": ""
  },
  {
    "id": "openai/gpt-5.5-pro",
    "description": ""
  },
  {
    "id": "openai/gpt-5.4-mini",
    "description": ""
  },
  {
    "id": "google/gemini-4-neon",
    "description": ""
  },
  {
    "id": "google/gemini-4-hydrogen",
    "description": ""
  },
  {
    "id": "google/gemini-4-carbon",
    "description": ""
  },
  {
    "id": "google/gemini-4-argon",
    "description": ""
  },
  {
    "id": "google/gemini-3.8-flash",
    "description": ""
  },
  {
    "id": "x-ai/grok-4.7",
    "description": ""
  },
  {
    "id": "deepseek/deepseek-v4-pro",
    "description": ""
  },
  {
    "id": "deepseek/deepseek-v4-pro-0813",
    "description": "dated snapshot of v4-pro"
  },
  {
    "id": "deepseek/deepseek-v4.1-flash",
    "description": ""
  },
  {
    "id": "deepseek/deepseek-v4.1-flash-1017",
    "description": "dated snapshot of v4.1-flash"
  },
  {
    "id": "qwen/qwen3.8-max-0902",
    "description": ""
  },
  {
    "id": "qwen/qwen3.8-flash",
    "description": ""
  },
  {
    "id": "moonshotai/kimi-k3",
    "description": "recommended"
  },
  {
    "id": "minimax/minimax-m3",
    "description": ""
  },
  {
    "id": "z-ai/glm-5.3",
    "description": "default"
  },
  {
    "id": "z-ai/glm-5.3-flash",
    "description": ""
  },
  {
    "id": "z-ai/glm-5.3-flashx",
    "description": "high-speed tier of glm-5.3-flash"
  },
  {
    "id": "xiaomi/mimo-v2.6-pro",
    "description": ""
  },
  {
    "id": "xiaomi/mimo-v2.6-flash",
    "description": ""
  },
  {
    "id": "xiaomi/mimo-v2.6-pro-ultraspeed",
    "description": ""
  },
  {
    "id": "tencent/hy4-preview",
    "description": ""
  },
  {
    "id": "stepfun/step-3.7-flash",
    "description": ""
  },
  {
    "id": "nvidia/nemotron-3-super-120b-a12b",
    "description": ""
  },
  {
    "id": "meta/muse-spark-1.3",
    "description": ""
  },
  {
    "id": "meta/muse-spark-1.3-contributor",
    "description": ""
  },
  {
    "id": "sakana/fugu-ultra",
    "description": ""
  },
  {
    "id": "upstage/solar-pro4",
    "description": ""
  },
  {
    "id": "amazon/ergo-1.0",
    "description": ""
  },
  {
    "id": "openrouter/pareto-code",
    "description": "auto-routes to cheapest coder meeting openrouter.min_coding_score"
  },
  {
    "id": "nvidia/nemotron-3-ultra-550b-a55b:free",
    "description": "free"
  },
  {
    "id": "nvidia/nemotron-3.5-lightning:free",
    "description": "free"
  }
];

// Fallback Vercel AI Gateway snapshot as (model_id, description) pairs.
export const HERMES_VERCEL_MODELS: HermesModelDescription[] = [
  {
    "id": "moonshotai/kimi-k2.6",
    "description": "recommended"
  },
  {
    "id": "alibaba/qwen3.6-plus",
    "description": ""
  },
  {
    "id": "zai/glm-5.1",
    "description": ""
  },
  {
    "id": "minimax/minimax-m2.7",
    "description": ""
  },
  {
    "id": "anthropic/claude-sonnet-4.6",
    "description": ""
  },
  {
    "id": "anthropic/claude-opus-4.7",
    "description": ""
  },
  {
    "id": "anthropic/claude-opus-4.6",
    "description": ""
  },
  {
    "id": "anthropic/claude-haiku-4.5",
    "description": ""
  },
  {
    "id": "openai/gpt-5.4",
    "description": ""
  },
  {
    "id": "openai/gpt-5.4-mini",
    "description": ""
  },
  {
    "id": "openai/gpt-5.3-codex",
    "description": ""
  },
  {
    "id": "google/gemini-3.1-pro-preview",
    "description": ""
  },
  {
    "id": "google/gemini-3-flash",
    "description": ""
  },
  {
    "id": "google/gemini-3.1-flash-lite-preview",
    "description": ""
  },
  {
    "id": "xai/grok-4.20-reasoning",
    "description": ""
  }
];

// OpenRouter entries the Nous Portal does not carry.
export const HERMES_OPENROUTER_ONLY: string[] = [
  "meta/muse-spark-1.3-contributor",
  "openrouter/pareto-code"
];

// Canonical provider registry: slug, short label, picker description.
export const HERMES_CANONICAL_PROVIDERS: HermesCanonicalProvider[] = [
  {
    "slug": "fireworks",
    "label": "Fireworks AI",
    "tui_desc": "Fireworks AI (OpenAI-compatible direct model API)"
  },
  {
    "slug": "openrouter",
    "label": "OpenRouter",
    "tui_desc": "OpenRouter (Pay-per-use API aggregator)"
  },
  {
    "slug": "moa",
    "label": "Mixture of Agents",
    "tui_desc": "Mixture of Agents (named presets; aggregator acts after reference models)"
  },
  {
    "slug": "novita",
    "label": "NovitaAI",
    "tui_desc": "NovitaAI (Cloud: Model API, Agent Sandbox, GPU Cloud)"
  },
  {
    "slug": "lmstudio",
    "label": "LM Studio",
    "tui_desc": "LM Studio (Local desktop app with built-in model server)"
  },
  {
    "slug": "anthropic",
    "label": "Anthropic",
    "tui_desc": "Anthropic (Claude models via API key or Claude Code)"
  },
  {
    "slug": "openai-codex",
    "label": "ChatGPT or Codex Subscription",
    "tui_desc": "ChatGPT or Codex Subscription (Sign in with your ChatGPT account, uses Codex models)"
  },
  {
    "slug": "openai-api",
    "label": "OpenAI API",
    "tui_desc": "OpenAI API (api.openai.com, API key)"
  },
  {
    "slug": "alibaba",
    "label": "Qwen Cloud",
    "tui_desc": "Qwen Cloud / DashScope (Qwen + multi-provider)"
  },
  {
    "slug": "xai-oauth",
    "label": "xAI Grok OAuth (SuperGrok / Premium+)",
    "tui_desc": "xAI Grok OAuth (SuperGrok / Premium+ subscription)"
  },
  {
    "slug": "xiaomi",
    "label": "Xiaomi MiMo",
    "tui_desc": "Xiaomi MiMo (MiMo-V2.5 and V2 models: pro, omni, flash)"
  },
  {
    "slug": "tencent-tokenhub",
    "label": "Tencent TokenHub",
    "tui_desc": "Tencent TokenHub (Hy4 preview via tokenhub.tencentmaas.com)"
  },
  {
    "slug": "tencent-tokenplan",
    "label": "Tencent TokenPlan",
    "tui_desc": "Tencent TokenPlan (Hy4 preview via api.lkeap.cloud.tencent.com, Anthropic Messages)"
  },
  {
    "slug": "nvidia",
    "label": "NVIDIA NIM",
    "tui_desc": "NVIDIA NIM (Nemotron models via build.nvidia.com or local NIM)"
  },
  {
    "slug": "huggingface",
    "label": "Hugging Face",
    "tui_desc": "Hugging Face Inference Providers"
  },
  {
    "slug": "vertex",
    "label": "Google Vertex AI",
    "tui_desc": "Google Vertex AI (Gemini via GCP; OAuth2 service account or ADC, GCP billing/quotas)"
  },
  {
    "slug": "deepseek",
    "label": "DeepSeek",
    "tui_desc": "DeepSeek (V3, R1, coder, direct API)"
  },
  {
    "slug": "xai",
    "label": "xAI",
    "tui_desc": "xAI Grok (Direct API)"
  },
  {
    "slug": "zai",
    "label": "Z.AI / GLM",
    "tui_desc": "Z.AI / GLM (Zhipu direct API)"
  },
  {
    "slug": "kimi-coding",
    "label": "Kimi / Kimi Coding Plan",
    "tui_desc": "Kimi Coding Plan (api.kimi.com & Moonshot API)"
  },
  {
    "slug": "kimi-coding-cn",
    "label": "Kimi / Moonshot (China)",
    "tui_desc": "Kimi / Moonshot China (Domestic direct API)"
  },
  {
    "slug": "stepfun",
    "label": "StepFun Step Plan",
    "tui_desc": "StepFun Step Plan (Agent / coding models via Step Plan API)"
  },
  {
    "slug": "minimax",
    "label": "MiniMax",
    "tui_desc": "MiniMax (Global direct API)"
  },
  {
    "slug": "minimax-oauth",
    "label": "MiniMax (OAuth)",
    "tui_desc": "MiniMax via OAuth browser login (Coding Plan, minimax.io)"
  },
  {
    "slug": "minimax-cn",
    "label": "MiniMax (China)",
    "tui_desc": "MiniMax China (Domestic direct API)"
  },
  {
    "slug": "ollama-cloud",
    "label": "Ollama Cloud",
    "tui_desc": "Ollama Cloud (Cloud-hosted open models, ollama.com)"
  },
  {
    "slug": "arcee",
    "label": "Arcee AI",
    "tui_desc": "Arcee AI (Trinity models, direct API)"
  },
  {
    "slug": "gmi",
    "label": "GMI Cloud",
    "tui_desc": "GMI Cloud (Multi-model direct API)"
  },
  {
    "slug": "kilocode",
    "label": "Kilo Code",
    "tui_desc": "Kilo Code (Kilo Gateway API)"
  },
  {
    "slug": "opencode-zen",
    "label": "OpenCode Zen",
    "tui_desc": "OpenCode Zen (Curated models, pay-as-you-go)"
  },
  {
    "slug": "opencode-go",
    "label": "OpenCode Go",
    "tui_desc": "OpenCode Go (Open models subscription)"
  },
  {
    "slug": "bedrock",
    "label": "AWS Bedrock",
    "tui_desc": "AWS Bedrock (Claude, Nova, Llama, DeepSeek; IAM or API key)"
  },
  {
    "slug": "azure-foundry",
    "label": "Azure Foundry",
    "tui_desc": "Azure Foundry (OpenAI-style or Anthropic-style endpoint, your Azure AI deployment)"
  },
  {
    "slug": "ai-gateway",
    "label": "Vercel AI Gateway",
    "tui_desc": "Vercel AI Gateway (Multi-model aggregator)"
  },
  {
    "slug": "qwen-oauth",
    "label": "Qwen OAuth (Portal)",
    "tui_desc": "Qwen OAuth (Discontinued; existing Qwen CLI login only)"
  }
];

// Display groups for the interactive pickers (Hermes `PROVIDER_GROUPS`).
export const HERMES_PROVIDER_GROUPS: Record<string, HermesProviderGroup> = {
  "kimi": {
    "label": "Kimi / Moonshot",
    "description": "Coding Plan, Moonshot global & China endpoints",
    "members": [
      "kimi-coding",
      "kimi-coding-cn"
    ]
  },
  "minimax": {
    "label": "MiniMax",
    "description": "Global, OAuth Coding Plan & China endpoints",
    "members": [
      "minimax",
      "minimax-oauth",
      "minimax-cn"
    ]
  },
  "xai": {
    "label": "xAI Grok",
    "description": "Direct API or SuperGrok / Premium+ OAuth",
    "members": [
      "xai",
      "xai-oauth"
    ]
  },
  "openai": {
    "label": "OpenAI",
    "description": "ChatGPT/Codex subscription or direct OpenAI API",
    "members": [
      "openai-codex",
      "openai-api"
    ]
  },
  "qwen": {
    "label": "Qwen",
    "description": "Qwen Cloud / DashScope, Coding Plan, Token Plan & Qwen CLI OAuth",
    "members": [
      "alibaba",
      "alibaba-cn",
      "alibaba-coding-plan",
      "alibaba-coding-plan-cn",
      "alibaba-token-plan",
      "alibaba-token-plan-cn",
      "qwen-oauth"
    ]
  },
  "opencode": {
    "label": "OpenCode",
    "description": "Zen pay-as-you-go or Go subscription",
    "members": [
      "opencode-zen",
      "opencode-go"
    ]
  },
  "tencent": {
    "label": "Tencent Hy",
    "description": "Hy4 / Hy3 via TokenHub & TokenPlan",
    "members": [
      "tencent-tokenhub",
      "tencent-tokenplan"
    ]
  }
};

// Alias -> canonical slug (Hermes `_PROVIDER_ALIASES`).
export const HERMES_PROVIDER_ALIASES: Record<string, string> = {
  "glm": "zai",
  "z-ai": "zai",
  "z.ai": "zai",
  "zhipu": "zai",
  "google-vertex": "vertex",
  "vertex-ai": "vertex",
  "gcp-vertex": "vertex",
  "vertexai": "vertex",
  "kimi": "kimi-coding",
  "moonshot": "kimi-coding",
  "kimi-cn": "kimi-coding-cn",
  "moonshot-cn": "kimi-coding-cn",
  "step": "stepfun",
  "stepfun-coding-plan": "stepfun",
  "arcee-ai": "arcee",
  "arceeai": "arcee",
  "gmi-cloud": "gmi",
  "gmicloud": "gmi",
  "fireworks-ai": "fireworks",
  "fw": "fireworks",
  "actual-computer": "actual",
  "actualcomputer": "actual",
  "aci": "actual",
  "nebius": "nebius-token-factory",
  "nebius-tokenfactory": "nebius-token-factory",
  "nebius-tf": "nebius-token-factory",
  "token-factory": "nebius-token-factory",
  "tokenfactory": "nebius-token-factory",
  "minimax-china": "minimax-cn",
  "minimax_cn": "minimax-cn",
  "minimax-portal": "minimax-oauth",
  "minimax-global": "minimax-oauth",
  "minimax_oauth": "minimax-oauth",
  "claude": "anthropic",
  "claude-code": "anthropic",
  "deep-seek": "deepseek",
  "opencode": "opencode-zen",
  "zen": "opencode-zen",
  "go": "opencode-go",
  "opencode-go-sub": "opencode-go",
  "aigateway": "ai-gateway",
  "vercel": "ai-gateway",
  "vercel-ai-gateway": "ai-gateway",
  "kilo": "kilocode",
  "kilo-code": "kilocode",
  "kilo-gateway": "kilocode",
  "dashscope": "alibaba",
  "aliyun": "alibaba",
  "qwen": "alibaba",
  "alibaba-cloud": "alibaba",
  "qwen-portal": "qwen-oauth",
  "hf": "huggingface",
  "hugging-face": "huggingface",
  "huggingface-hub": "huggingface",
  "novita-ai": "novita",
  "novitaai": "novita",
  "mimo": "xiaomi",
  "xiaomi-mimo": "xiaomi",
  "tencent": "tencent-tokenhub",
  "tokenhub": "tencent-tokenhub",
  "tencent-cloud": "tencent-tokenhub",
  "tencentmaas": "tencent-tokenhub",
  "tokenplan": "tencent-tokenplan",
  "tencent-lkeap": "tencent-tokenplan",
  "aws": "bedrock",
  "aws-bedrock": "bedrock",
  "amazon-bedrock": "bedrock",
  "amazon": "bedrock",
  "grok": "xai",
  "grok-oauth": "xai-oauth",
  "xai-oauth": "xai-oauth",
  "x-ai-oauth": "xai-oauth",
  "xai-grok-oauth": "xai-oauth",
  "x-ai": "xai",
  "x.ai": "xai",
  "nim": "nvidia",
  "nvidia-nim": "nvidia",
  "build-nvidia": "nvidia",
  "nemotron": "nvidia",
  "lmstudio": "lmstudio",
  "lm-studio": "lmstudio",
  "lm_studio": "lmstudio",
  "chatgpt": "openai-codex",
  "chatgpt-codex": "openai-codex",
  "ollama": "custom",
  "ollama_cloud": "ollama-cloud",
  "local": "custom",
  "vllm": "custom"
};

// Providers whose silent auto-default uses the cost-safe catalog default.
export const HERMES_SILENT_DEFAULT_PROVIDERS: string[] = [
  "openrouter"
];

// Cost-safe default model for silent resolution; the live manifest labels the same
// entry `default: true` for OpenRouter.
export const HERMES_PREFERRED_SILENT_DEFAULT_MODEL = "z-ai/glm-5.3";

// Providers whose live model list leads the picker (Hermes
// `_LIVE_FIRST_PICKER_PROVIDERS`).
export const HERMES_LIVE_FIRST_PROVIDERS: string[] = [
  "meta-ai",
  "opencode-go",
  "opencode-zen"
];

// Providers where models.dev is authoritative (Hermes `_MODELS_DEV_PREFERRED`).
export const HERMES_MODELS_DEV_PREFERRED: string[] = [
  "cohere",
  "fireworks",
  "gemini",
  "google",
  "groq",
  "huggingface",
  "kilocode",
  "mistral",
  "nvidia",
  "opencode-go",
  "opencode-zen",
  "perplexity",
  "togetherai",
  "xai",
  "xai-oauth",
  "zai"
];

// Retired model ids kept for /model auto-detect only; not shown in pickers.
export const HERMES_RETIRED_ALIASES: Record<string, string[]> = {
  "deepseek": [
    "deepseek-chat",
    "deepseek-reasoner"
  ]
};

// Static xAI fallback and curated extras (Hermes `_XAI_*`).
export const HERMES_XAI_STATIC_FALLBACK: string[] = [
  "grok-4.6",
  "grok-build-0.1",
  "grok-4.5",
  "grok-4.3",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
  "grok-4.20-multi-agent-0309"
];
export const HERMES_XAI_CURATED_EXTRAS: string[] = [
  "grok-4.6",
  "grok-4.5",
  "grok-composer-2.5-fast"
];
export const HERMES_XAI_TOP_MODEL = "grok-4.6";

// Live-manifest defaults per provider (docs/api/model-catalog.json).
export const HERMES_MANIFEST_DEFAULTS: Record<string, string> = {
  "openrouter": "z-ai/glm-5.3"
};

// Provider profiles from plugins/model-providers (Hermes `ProviderProfile`
// declarative fields: identity, auth env vars, endpoints, capabilities).
export const HERMES_PROFILES: Record<string, HermesProviderProfile> = {
  "arcee": {
    "name": "arcee",
    "aliases": [
      "arcee-ai",
      "arceeai",
    ],
    "env_vars": [
      "ARCEEAI_API_KEY",
    ],
    "base_url": "https://api.arcee.ai/api/v1",
  },
  "azure-foundry": {
    "name": "azure-foundry",
    "aliases": [
      "azure",
      "azure-ai-foundry",
      "azure-ai",
    ],
    "display_name": "Azure Foundry",
    "description": "Microsoft Foundry - OpenAI-compatible endpoint (user-supplied base URL)",
    "signup_url": "https://ai.azure.com/",
    "env_vars": [
      "AZURE_FOUNDRY_API_KEY",
      "AZURE_FOUNDRY_BASE_URL",
    ],
    "base_url": "",
    "auth_type": "api_key",
  },
  "gmi": {
    "name": "gmi",
    "aliases": [
      "gmi-cloud",
      "gmicloud",
    ],
    "display_name": "GMI Cloud",
    "description": "GMI Cloud — multi-model direct API (slash-form model IDs)",
    "signup_url": "https://www.gmicloud.ai/",
    "env_vars": [
      "GMI_API_KEY",
      "GMI_BASE_URL",
    ],
    "base_url": "https://api.gmi-serving.com/v1",
    "auth_type": "api_key",
    "default_aux_model": "google/gemini-3.1-flash-lite-preview",
    "fallback_models": [
      "zai-org/GLM-5.1-FP8",
      "deepseek-ai/DeepSeek-V3.2",
      "moonshotai/Kimi-K2.5",
      "google/gemini-3.1-flash-lite-preview",
      "anthropic/claude-sonnet-5",
      "anthropic/claude-sonnet-4.6",
      "openai/gpt-5.4",
    ],
  },
  "huggingface": {
    "name": "huggingface",
    "aliases": [
      "hf",
      "hugging-face",
      "huggingface-hub",
    ],
    "display_name": "HuggingFace",
    "description": "HuggingFace Inference API",
    "signup_url": "https://huggingface.co/settings/tokens",
    "env_vars": [
      "HF_TOKEN",
    ],
    "base_url": "https://router.huggingface.co/v1",
    "fallback_models": [
      "Qwen/Qwen3.5-72B-Instruct",
      "deepseek-ai/DeepSeek-V3.2",
    ],
  },
  "kilocode": {
    "name": "kilocode",
    "aliases": [
      "kilo-code",
      "kilo",
      "kilo-gateway",
    ],
    "env_vars": [
      "KILOCODE_API_KEY",
    ],
    "base_url": "https://api.kilo.ai/api/gateway",
    "default_aux_model": "google/gemini-3.6-flash",
  },
  "novita": {
    "name": "novita",
    "aliases": [
      "novita-ai",
      "novitaai",
    ],
    "display_name": "NovitaAI",
    "description": "NovitaAI — AI-native cloud for builders and agents",
    "signup_url": "https://novita.ai/settings/key-management",
    "env_vars": [
      "NOVITA_API_KEY",
      "NOVITA_BASE_URL",
    ],
    "base_url": "https://api.novita.ai/openai/v1",
    "auth_type": "api_key",
    "default_aux_model": "deepseek/deepseek-v3-0324",
    "fallback_models": [
      "moonshotai/kimi-k2.5",
      "minimax/minimax-m2.7",
      "zai-org/glm-5",
      "deepseek/deepseek-v3-0324",
      "deepseek/deepseek-r1-0528",
      "qwen/qwen3-235b-a22b-fp8",
    ],
  },
  "openai-codex": {
    "name": "openai-codex",
    "aliases": [
      "codex",
      "openai_codex",
    ],
    "base_url": "https://chatgpt.com/backend-api/codex",
    "auth_type": "oauth_external",
    "api_mode": "codex_responses",
  },
  "stepfun": {
    "name": "stepfun",
    "aliases": [
      "step",
      "stepfun-coding-plan",
    ],
    "env_vars": [
      "STEPFUN_API_KEY",
    ],
    "base_url": "https://api.stepfun.ai/step_plan/v1",
    "default_aux_model": "step-3.5-flash",
  },
  "xai": {
    "name": "xai",
    "aliases": [
      "grok",
      "x-ai",
      "x.ai",
    ],
    "env_vars": [
      "XAI_API_KEY",
    ],
    "base_url": "https://api.x.ai/v1",
    "auth_type": "api_key",
    "api_mode": "codex_responses",
  },
  "xiaomi": {
    "name": "xiaomi",
    "aliases": [
      "mimo",
      "xiaomi-mimo",
    ],
    "env_vars": [
      "XIAOMI_API_KEY",
    ],
    "base_url": "https://api.xiaomimimo.com/v1",
    "supports_vision": true,
    "supports_vision_tool_messages": false,
  },
  "actual": {
    "name": "actual",
    "aliases": [
      "actual-computer",
      "actualcomputer",
      "aci",
    ],
    "display_name": "Actual Computer",
    "description": "Actual Computer - hosted inference via api.actual.inc, or local ",
    "signup_url": "https://actual.inc",
    "env_vars": [
      "ACTUAL_API_KEY",
    ],
    "base_url": "https://api.actual.inc/v1",
    "auth_type": "api_key",
    "api_mode": "chat_completions",
  },
  "ai-gateway": {
    "name": "ai-gateway",
    "aliases": [
      "vercel",
      "vercel-ai-gateway",
      "ai_gateway",
      "aigateway",
    ],
    "env_vars": [
      "AI_GATEWAY_API_KEY",
    ],
    "base_url": "https://ai-gateway.vercel.sh/v1",
    "default_aux_model": "google/gemini-3-flash",
  },
  "alibaba": {
    "name": "alibaba",
    "aliases": [
      "dashscope",
      "alibaba-cloud",
      "qwen-dashscope",
      "aliyun",
    ],
    "display_name": "Alibaba Cloud DashScope (China)",
    "description": "Alibaba Cloud DashScope, mainland-China endpoint",
    "signup_url": "https://help.aliyun.com/zh/model-studio/",
    "env_vars": [
      "DASHSCOPE_API_KEY",
    ],
    "base_url": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "auth_type": "api_key",
  },
  "alibaba-cn": {
    "name": "alibaba-cn",
    "aliases": [
      "dashscope-cn",
      "alibaba-cloud-cn",
    ],
    "display_name": "Alibaba Cloud DashScope (China)",
    "description": "Alibaba Cloud DashScope, mainland-China endpoint",
    "signup_url": "https://help.aliyun.com/zh/model-studio/",
    "env_vars": [
      "DASHSCOPE_API_KEY",
      "DASHSCOPE_CN_BASE_URL",
    ],
    "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "auth_type": "api_key",
  },
  "alibaba-token-plan": {
    "name": "alibaba-token-plan",
    "aliases": [
      "dashscope-token-plan",
    ],
    "display_name": "Alibaba Cloud DashScope (China)",
    "description": "Alibaba Cloud DashScope, mainland-China endpoint",
    "signup_url": "https://help.aliyun.com/zh/model-studio/",
    "env_vars": [
      "ALIBABA_TOKEN_PLAN_API_KEY",
      "ALIBABA_TOKEN_PLAN_BASE_URL",
    ],
    "base_url": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    "auth_type": "api_key",
  },
  "alibaba-token-plan-cn": {
    "name": "alibaba-token-plan-cn",
    "aliases": [
      "dashscope-token-plan-cn",
    ],
    "display_name": "Alibaba Cloud DashScope (China)",
    "description": "Alibaba Cloud DashScope, mainland-China endpoint",
    "signup_url": "https://help.aliyun.com/zh/model-studio/",
    "env_vars": [
      "ALIBABA_TOKEN_PLAN_CN_API_KEY",
      "ALIBABA_TOKEN_PLAN_API_KEY",
      "ALIBABA_TOKEN_PLAN_CN_BASE_URL",
    ],
    "base_url": "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "auth_type": "api_key",
  },
  "alibaba-coding-plan": {
    "name": "alibaba-coding-plan",
    "aliases": [
      "alibaba_coding",
      "alibaba-coding",
      "dashscope-coding",
    ],
    "display_name": "Alibaba Cloud (Coding Plan)",
    "description": "Alibaba Cloud Coding Plan (Dedicated coding tier)",
    "signup_url": "https://help.aliyun.com/zh/model-studio/",
    "env_vars": [
      "ALIBABA_CODING_PLAN_API_KEY",
      "DASHSCOPE_API_KEY",
      "ALIBABA_CODING_PLAN_BASE_URL",
    ],
    "base_url": "https://coding-intl.dashscope.aliyuncs.com/v1",
    "auth_type": "api_key",
  },
  "alibaba-coding-plan-cn": {
    "name": "alibaba-coding-plan-cn",
    "aliases": [
      "alibaba-coding-cn",
      "dashscope-coding-cn",
    ],
    "display_name": "Alibaba Cloud (Coding Plan)",
    "description": "Alibaba Cloud Coding Plan (Dedicated coding tier)",
    "signup_url": "https://help.aliyun.com/zh/model-studio/",
    "env_vars": [
      "ALIBABA_CODING_PLAN_CN_API_KEY",
      "ALIBABA_CODING_PLAN_API_KEY",
      "DASHSCOPE_API_KEY",
      "ALIBABA_CODING_PLAN_CN_BASE_URL",
    ],
    "base_url": "https://coding.dashscope.aliyuncs.com/v1",
    "auth_type": "api_key",
  },
  "anthropic": {
    "name": "anthropic",
    "aliases": [
      "claude",
      "claude-oauth",
      "claude-code",
    ],
    "env_vars": [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ],
    "base_url": "https://api.anthropic.com",
    "auth_type": "api_key",
    "api_mode": "anthropic_messages",
    "default_aux_model": "claude-haiku-4-5-20251001",
  },
  "bedrock": {
    "name": "bedrock",
    "aliases": [
      "aws",
      "aws-bedrock",
      "amazon-bedrock",
      "amazon",
    ],
    "base_url": "https://bedrock-runtime.us-east-1.amazonaws.com",
    "auth_type": "aws_sdk",
    "api_mode": "bedrock_converse",
  },
  "commandcode": {
    "name": "commandcode",
    "aliases": [
      "commandcode-chat",
    ],
    "display_name": "CommandCode",
    "description": "CommandCode — 20+ models via OpenAI-compatible API",
    "signup_url": "https://commandcode.ai/",
    "env_vars": [
      "COMMANDCODE_API_KEY",
      "COMMANDCODE_BASE_URL",
    ],
    "base_url": "https://api.commandcode.ai/provider/v1",
    "api_mode": "chat_completions",
    "default_aux_model": "deepseek/deepseek-v4-flash",
    "fallback_models": [
      "deepseek/deepseek-v4-pro",
      "deepseek/deepseek-v4-flash",
      "Qwen/Qwen3.7-Max",
      "Qwen/Qwen3.6-Plus",
      "moonshotai/Kimi-K2.6",
      "zai-org/GLM-5.1",
      "MiniMaxAI/MiniMax-M2.7",
      "stepfun/Step-3.5-Flash",
      "xiaomi/mimo-v2.5-pro",
      "google/gemini-3.5-flash",
      "gpt-5.5",
    ],
  },
  "commandcode-anthropic": {
    "name": "commandcode-anthropic",
    "aliases": [
      "commandcode-claude",
    ],
    "display_name": "CommandCode",
    "description": "CommandCode — 20+ models via OpenAI-compatible API",
    "signup_url": "https://commandcode.ai/",
    "env_vars": [
      "COMMANDCODE_API_KEY",
      "COMMANDCODE_ANTHROPIC_BASE_URL",
    ],
    "base_url": "https://api.commandcode.ai/provider/v1",
    "api_mode": "anthropic_messages",
    "default_aux_model": "deepseek/deepseek-v4-flash",
    "fallback_models": [
      "deepseek/deepseek-v4-pro",
      "deepseek/deepseek-v4-flash",
      "Qwen/Qwen3.7-Max",
      "Qwen/Qwen3.6-Plus",
      "moonshotai/Kimi-K2.6",
      "zai-org/GLM-5.1",
      "MiniMaxAI/MiniMax-M2.7",
      "stepfun/Step-3.5-Flash",
      "xiaomi/mimo-v2.5-pro",
      "google/gemini-3.5-flash",
      "gpt-5.5",
    ],
  },
  "custom": {
    "name": "custom",
    "aliases": [
      "ollama",
      "local",
      "vllm",
      "llamacpp",
      "llama.cpp",
      "llama-cpp",
    ],
    "base_url": "",
  },
  "deepinfra": {
    "name": "deepinfra",
    "aliases": [
      "deep-infra",
      "deepinfra-ai",
    ],
    "display_name": "DeepInfra",
    "description": "DeepInfra — 100+ open models, pay-per-use",
    "signup_url": "https://deepinfra.com/dash/api_keys",
    "env_vars": [
      "DEEPINFRA_API_KEY",
      "DEEPINFRA_BASE_URL",
    ],
    "base_url": "https://api.deepinfra.com/v1/openai",
    "auth_type": "api_key",
    "default_aux_model": "deepseek-ai/DeepSeek-V4-Flash",
  },
  "deepseek": {
    "name": "deepseek",
    "aliases": [
      "deepseek-chat",
      "deep-seek",
    ],
    "display_name": "DeepSeek",
    "description": "DeepSeek — native DeepSeek API",
    "signup_url": "https://platform.deepseek.com/",
    "env_vars": [
      "DEEPSEEK_API_KEY",
    ],
    "base_url": "https://api.deepseek.com/v1",
    "default_aux_model": "deepseek-flash",
    "fallback_models": [
      "deepseek-v4-pro",
      "deepseek-flash",
    ],
  },
  "fireworks": {
    "name": "fireworks",
    "aliases": [
      "fireworks-ai",
      "fw",
    ],
    "display_name": "Fireworks AI",
    "description": "Fireworks AI — OpenAI-compatible direct model API",
    "signup_url": "https://app.fireworks.ai/settings/users/api-keys",
    "env_vars": [
      "FIREWORKS_API_KEY",
    ],
    "base_url": "https://api.fireworks.ai/inference/v1",
    "auth_type": "api_key",
    "default_aux_model": "accounts/fireworks/models/glm-5p2",
    "fallback_models": [
      "accounts/fireworks/models/kimi-k2p6",
      "accounts/fireworks/models/glm-5p2",
      "accounts/fireworks/models/kimi-k2p7-code",
    ],
  },
  "lmstudio": {
    "name": "lmstudio",
    "display_name": "LM Studio",
    "env_vars": [
      "LM_API_KEY",
      "LM_BASE_URL",
    ],
    "base_url": "",
  },
  "meta-ai": {
    "name": "meta-ai",
    "aliases": [
      "meta",
      "muse",
      "muse-spark",
      "model-api",
      "msl",
    ],
    "display_name": "Meta Model API",
    "description": "Meta Muse Spark family (Meta Superintelligence Labs)",
    "signup_url": "https://developer.meta.com/ai/",
    "env_vars": [
      "MODEL_API_KEY",
      "META_API_KEY",
      "META_MODEL_API_KEY",
      "META_BASE_URL",
    ],
    "base_url": "https://api.meta.ai/v1",
    "auth_type": "api_key",
    "api_mode": "codex_responses",
    "default_aux_model": "muse-spark-1.2-contributor",
    "fallback_models": [
      "muse-spark-1.2",
    ],
  },
  "minimax": {
    "name": "minimax",
    "aliases": [
      "mini-max",
    ],
    "display_name": "MiniMax (OAuth)",
    "description": "MiniMax via OAuth browser flow — no API key required",
    "signup_url": "https://api.minimax.io/",
    "env_vars": [
      "MINIMAX_API_KEY",
    ],
    "base_url": "https://api.minimax.io/anthropic",
    "auth_type": "api_key",
    "api_mode": "anthropic_messages",
    "default_aux_model": "MiniMax-M3",
  },
  "minimax-cn": {
    "name": "minimax-cn",
    "aliases": [
      "minimax-china",
      "minimax_cn",
    ],
    "display_name": "MiniMax (OAuth)",
    "description": "MiniMax via OAuth browser flow — no API key required",
    "signup_url": "https://api.minimax.io/",
    "env_vars": [
      "MINIMAX_CN_API_KEY",
    ],
    "base_url": "https://api.minimaxi.com/anthropic",
    "auth_type": "api_key",
    "api_mode": "anthropic_messages",
    "default_aux_model": "MiniMax-M3",
  },
  "minimax-oauth": {
    "name": "minimax-oauth",
    "aliases": [
      "minimax_oauth",
      "minimax-portal",
      "minimax-global",
      "minimax-oauth-io",
    ],
    "display_name": "MiniMax (OAuth)",
    "description": "MiniMax via OAuth browser flow — no API key required",
    "signup_url": "https://api.minimax.io/",
    "env_vars": [
      "MINIMAX_API_KEY",
    ],
    "base_url": "https://api.minimax.io/anthropic",
    "auth_type": "oauth_external",
    "api_mode": "anthropic_messages",
    "default_aux_model": "MiniMax-M3",
  },
  "nebius-token-factory": {
    "name": "nebius-token-factory",
    "aliases": [
      "nebius",
      "nebius-tokenfactory",
      "nebius-tf",
      "token-factory",
      "tokenfactory",
    ],
    "display_name": "Nebius Token Factory",
    "description": "Nebius Token Factory — OpenAI-compatible inference",
    "signup_url": "https://tokenfactory.nebius.com/",
    "env_vars": [
      "NEBIUS_API_KEY",
      "NEBIUS_TOKEN_FACTORY_API_KEY",
      "NEBIUS_BASE_URL",
    ],
    "base_url": "https://api.tokenfactory.nebius.com/v1",
    "models_url": "https://api.tokenfactory.nebius.com/v1/models?verbose=true",
    "auth_type": "api_key",
    "default_aux_model": "nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B",
    "fallback_models": [
      "Qwen/Qwen3.5-397B-A17B-fast",
      "deepseek-ai/DeepSeek-V4-Pro",
      "zai-org/GLM-5.1",
      "moonshotai/Kimi-K2.5-fast",
      "MiniMaxAI/MiniMax-M2.5-fast",
      "deepseek-ai/DeepSeek-V3.2-fast",
      "NousResearch/Hermes-4-70B",
      "openai/gpt-oss-120b-fast",
      "meta-llama/Llama-3.3-70B-Instruct",
    ],
  },
  "nvidia": {
    "name": "nvidia",
    "aliases": [
      "nvidia-nim",
      "nim",
      "build-nvidia",
      "nemotron",
    ],
    "display_name": "NVIDIA NIM",
    "description": "NVIDIA NIM — accelerated inference",
    "signup_url": "https://build.nvidia.com/",
    "env_vars": [
      "NVIDIA_API_KEY",
    ],
    "base_url": "https://integrate.api.nvidia.com/v1",
    "fallback_models": [
      "nvidia/llama-3.1-nemotron-70b-instruct",
      "nvidia/llama-3.3-70b-instruct",
    ],
  },
  "ollama-cloud": {
    "name": "ollama-cloud",
    "aliases": [
      "ollama_cloud",
    ],
    "env_vars": [
      "OLLAMA_API_KEY",
    ],
    "base_url": "https://ollama.com/v1",
    "default_aux_model": "nemotron-3-nano:30b",
  },
  "opencode-zen": {
    "name": "opencode-zen",
    "aliases": [
      "opencode",
      "opencode_zen",
      "zen",
    ],
    "env_vars": [
      "OPENCODE_ZEN_API_KEY",
    ],
    "base_url": "https://opencode.ai/zen/v1",
    "default_aux_model": "gemini-3-flash",
  },
  "opencode-go": {
    "name": "opencode-go",
    "aliases": [
      "opencode_go",
      "go",
      "opencode-go-sub",
    ],
    "env_vars": [
      "OPENCODE_GO_API_KEY",
    ],
    "base_url": "https://opencode.ai/zen/go/v1",
    "default_aux_model": "gemini-3-flash",
  },
  "openrouter": {
    "name": "openrouter",
    "aliases": [
      "or",
    ],
    "display_name": "OpenRouter",
    "description": "OpenRouter — unified API for 200+ models",
    "signup_url": "https://openrouter.ai/keys",
    "env_vars": [
      "OPENROUTER_API_KEY",
    ],
    "base_url": "https://openrouter.ai/api/v1",
    "models_url": "https://openrouter.ai/api/v1/models",
    "fallback_models": [
      "anthropic/claude-sonnet-4.6",
      "openai/gpt-5.4",
      "deepseek/deepseek-chat",
      "google/gemini-3.8-flash",
      "google/gemini-3.7-flash",
      "qwen/qwen3-plus",
    ],
  },
  "qwen-oauth": {
    "name": "qwen-oauth",
    "aliases": [
      "qwen",
      "qwen-portal",
      "qwen-cli",
    ],
    "env_vars": [
      "QWEN_API_KEY",
    ],
    "base_url": "https://portal.qwen.ai/v1",
    "auth_type": "oauth_external",
  },
  "router": {
    "name": "router",
    "aliases": [
      "ramp-router",
      "ramp",
      "router.com",
    ],
    "display_name": "Ramp Router",
    "description": "Ramp Router (router.com) — routes each request to the cheapest model that clears your quality bar",
    "signup_url": "https://app.router.com/keys",
    "env_vars": [
      "RAMP_ROUTER_API_KEY",
      "ROUTER_API_KEY",
      "RAMP_ROUTER_BASE_URL",
    ],
    "base_url": "https://api.router.com/v1",
    "auth_type": "api_key",
    "api_mode": "codex_responses",
    "default_aux_model": "gpt-5.4-mini",
  },
  "tencent-tokenhub": {
    "name": "tencent-tokenhub",
    "display_name": "Tencent TokenHub",
    "env_vars": [
      "TOKENHUB_API_KEY",
      "TOKENHUB_BASE_URL",
    ],
    "base_url": "https://tokenhub.tencentmaas.com/v1",
  },
  "upstage": {
    "name": "upstage",
    "aliases": [
      "solar",
    ],
    "display_name": "Upstage Solar",
    "description": "Upstage (Solar API)",
    "signup_url": "https://console.upstage.ai/api-keys",
    "env_vars": [
      "UPSTAGE_API_KEY",
      "UPSTAGE_BASE_URL",
    ],
    "base_url": "https://api.upstage.ai/v1",
    "auth_type": "api_key",
    "fallback_models": [
      "solar-pro3",
    ],
  },
  "vertex": {
    "name": "vertex",
    "aliases": [
      "google-vertex",
      "vertex-ai",
      "gcp-vertex",
      "vertexai",
    ],
    "base_url": "https://aiplatform.googleapis.com",
    "auth_type": "vertex",
    "api_mode": "chat_completions",
    "default_aux_model": "google/gemini-3.6-flash",
  },
  "zai": {
    "name": "zai",
    "aliases": [
      "glm",
      "z-ai",
      "z.ai",
      "zhipu",
    ],
    "display_name": "Z.AI (GLM)",
    "description": "Z.AI / GLM — Zhipu AI models",
    "signup_url": "https://z.ai/",
    "env_vars": [
      "GLM_API_KEY",
      "ZAI_API_KEY",
      "Z_AI_API_KEY",
    ],
    "base_url": "https://api.z.ai/api/paas/v4",
    "default_aux_model": "glm-4.5-flash",
    "fallback_models": [
      "glm-5.2",
      "glm-5",
      "glm-4-9b",
    ],
  },
  "kimi-coding": {
    "name": "kimi-coding",
    "aliases": [
      "kimi",
      "moonshot",
      "kimi-for-coding",
    ],
    "env_vars": [
      "KIMI_API_KEY",
      "KIMI_CODING_API_KEY",
    ],
    "base_url": "https://api.moonshot.ai/v1",
  },
  "kimi-coding-cn": {
    "name": "kimi-coding-cn",
    "aliases": [
      "kimi-cn",
      "moonshot-cn",
    ],
    "env_vars": [
      "KIMI_CN_API_KEY",
    ],
    "base_url": "https://api.moonshot.cn/v1",
  },
  "tencent-tokenplan": {
    "name": "tencent-tokenplan",
    "aliases": [
      "tokenplan",
    ],
    "display_name": "Tencent TokenPlan",
    "env_vars": [
      "TENCENT_TOKENPLAN_API_KEY",
    ],
    "base_url": "https://api.lkeap.cloud.tencent.com/plan/anthropic",
    "auth_type": "api_key",
    "api_mode": "anthropic_messages",
  },
};
