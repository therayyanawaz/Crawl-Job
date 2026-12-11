// Route mapping between the Hermes catalog slugs and this project's
// provider routes (the first segment of MODEL_ID).
//
// Hermes is the source of truth for provider identity, labels, groups,
// aliases and per-provider model rows. This file only answers the local
// questions Hermes does not need: which base URL and wire format does this
// project use for a slug, which env var carries its key, and which local
// provider id the exported MODEL_ID must carry.
//
// Rules (same as before this copy; keep them):
//   - Direct vendors: MODEL_ID = "<provider-row>/<bare-model>". The bridge
//     strips the first segment and sends the bare id to the vendor.
//   - Aggregators (openrouter, ai-gateway, kilocode, opencode-*,
//     novita, gmi, deepinfra, fireworks, huggingface, bedrock, ...):
//     MODEL_ID keeps the vendor prefix inside the model name, because the
//     gateway needs it (`openrouter/openai/gpt-5.5` -> wire `openai/gpt-5.5`).
//   - A provider with a non-empty Hermes `base_url` in this map is
//     reachable through `src/utils/modelSelectBridge.ts` PROVIDER_MAP.

import {
  HERMES_CANONICAL_PROVIDERS,
  HERMES_PROFILES,
  type HermesProviderProfile,
} from "./hermesCatalogData.js";
import {
  normalizeCatalogProvider,
  providerCatalogNames,
  providerLabel,
  staticCatalog,
} from "./hermesCatalog.js";

export interface ProviderRoute {
  /** Hermes slug. */
  slug: string;
  /** Base URL this project calls. "" means the slug is catalog-only here. */
  baseUrl: string;
  apiFormat: "openai" | "anthropic" | "ollama" | "gemini";
  authHeader: "Authorization" | "x-api-key" | null;
  extraHeaders: Record<string, string>;
  /** First env var in the Hermes profile that is a key (not a *_BASE_URL). */
  authEnvVar: string | null;
  /** All candidate key env vars, in Hermes order. */
  authEnvVars: string[];
  /** Hermes auth_type, verbatim. */
  hermesAuthType: string;
  /** Singular local provider id used in MODEL_ID for direct vendors. */
  localProviderId: string;
}

/** Providers whose model ids keep their vendor prefix on the wire. */
const AGGREGATOR_SLUGS = new Set([
  "openrouter",
  "ai-gateway",
  "kilocode",
  "opencode-zen",
  "opencode-go",
  "novita",
  "gmi",
  "deepinfra",
  "fireworks",
  "huggingface",
  "bedrock",
  "actual",
  "commandcode",
  "commandcode-anthropic",
  "meta-ai",
  "nebius-token-factory",
  "router",
  "upstage",
  "volcengine",
  "byteplus",
  "groq",
  "cerebras",
  "deepseek",
]);

/**
 * Local overrides where this project must differ from the Hermes profile:
 * verified endpoints, the GitHub token for Copilot, the local servers, and
 * the project-owned `custom` provider. Everything not listed here falls
 * back to the Hermes profile values.
 */
const LOCAL_OVERRIDES: Record<string, Partial<ProviderRoute> & { authEnvVar?: string | null }> = {
  anthropic: { baseUrl: "https://api.anthropic.com", apiFormat: "anthropic", authHeader: "x-api-key" },
  "openai-api": { localProviderId: "openai", baseUrl: "https://api.openai.com" , authEnvVar: "OPENAI_API_KEY" },
  openai: { localProviderId: "openai", baseUrl: "https://api.openai.com", authEnvVar: "OPENAI_API_KEY" },
  "openai-codex": { baseUrl: "https://chatgpt.com/backend-api/codex" },
  google: { localProviderId: "google", baseUrl: "https://generativelanguage.googleapis.com", apiFormat: "gemini", authHeader: null },
  gemini: { localProviderId: "google", baseUrl: "https://generativelanguage.googleapis.com", apiFormat: "gemini", authHeader: null },
  zai: { baseUrl: "https://api.z.ai/api/paas/v4" },
  moonshot: { baseUrl: "https://api.moonshot.ai/v1" },
  "kimi-coding": { baseUrl: "https://api.moonshot.ai/v1" },
  "kimi-coding-cn": { baseUrl: "https://api.moonshot.cn/v1" },
  xai: { baseUrl: "https://api.x.ai/v1" },
  // xAI OAuth is external browser sign-in (no API key route here):
  // catalog-only, so the runtime fails closed.
  "xai-oauth": { baseUrl: "https://cli-chat-proxy.grok.com/v1", authHeader: "Authorization", extraHeaders: { "X-XAI-Token-Auth": "xai-grok-cli", "x-authenticateresponse": "authenticate-response", "x-grok-client-mode": "headless", "x-grok-client-version": "1.0.67", "x-grok-client-identifier": "grok-shell" }, authEnvVar: null },
  mistral: { baseUrl: "https://api.mistral.ai/openai/v1" },
  deepseek: { baseUrl: "https://api.deepseek.com/v1" },
  "minimax-cn": { baseUrl: "https://api.minimaxi.com/anthropic", apiFormat: "anthropic", authHeader: "x-api-key" },
  "minimax-oauth": { baseUrl: "https://api.minimax.io/anthropic", apiFormat: "anthropic", authHeader: "x-api-key", authEnvVar: null },
  // Non-HTTP transports Hermes supports natively but this project cannot
  // serve over plain HTTP. Catalog-only: the runtime fails closed.
  bedrock: { baseUrl: "", authEnvVar: null },
  vertex: { baseUrl: "", authEnvVar: null },
  "azure-foundry": { authEnvVar: "AZURE_FOUNDRY_API_KEY" },
  // Hermes marks these codex_responses; this project serves them over plain
  // chat completions until a Responses-API transport exists for API keys.
  "meta-ai": { apiFormat: "openai" },
  router: { apiFormat: "openai" },
  xai: { apiFormat: "openai" },
  "tencent-tokenhub": { authEnvVar: "TOKENHUB_API_KEY" },
  "opencode-go": { baseUrl: "https://opencode.ai/zen/go/v1" },
  "qwen-oauth": { baseUrl: "https://portal.qwen.ai/v1", authHeader: "Authorization", authEnvVar: null },
  groq: { baseUrl: "https://api.groq.com/openai/v1" },
  cerebras: { baseUrl: "https://api.cerebras.ai/v1" },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    extraHeaders: {
      "HTTP-Referer": "https://github.com/therayyanawaz/Crawl-Job",
      "X-Title": "Crawl-Job",
    },
  },
  "github-copilot": {
    localProviderId: "github-copilot",
    baseUrl: "https://api.githubcopilot.com",
    authEnvVar: "GITHUB_TOKEN",
    extraHeaders: {
      "Copilot-Integration-Id": "vscode-chat",
      "Editor-Version": "vscode/1.104.1",
      "User-Agent": "HermesAgent/1.0",
      "Openai-Intent": "conversation-edits",
      "x-initiator": "user",
    },
  },
  github_copilot: {
    localProviderId: "github-copilot",
    baseUrl: "https://api.githubcopilot.com",
    authEnvVar: "GITHUB_TOKEN",
    extraHeaders: {
      "Copilot-Integration-Id": "vscode-chat",
      "Editor-Version": "vscode/1.104.1",
      "User-Agent": "HermesAgent/1.0",
      "Openai-Intent": "conversation-edits",
      "x-initiator": "user",
    },
  },
  huggingface: { baseUrl: "https://router.huggingface.co/v1" },
  volcengine: { baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
  byteplus: { baseUrl: "https://ark.ap-southeast.bytepluses.com/api/v3" },
  synthetic: { baseUrl: "https://api.synthetic.new/openai/v1" },
  ollama: { baseUrl: "http://localhost:11434", apiFormat: "ollama", authHeader: null, authEnvVar: null },
  lmstudio: { baseUrl: "http://localhost:1234/v1", authHeader: null, authEnvVar: null },
  custom: { localProviderId: "custom", authEnvVar: "CUSTOM_API_KEY" },
};

/** Local provider ids this project already serves (bridge PROVIDER_MAP keys). */
const LOCAL_PROVIDER_IDS = new Set([
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "zai",
  "moonshot",
  "kimi-coding",
  "xai",
  "mistral",
  "deepseek",
  "minimax",
  "groq",
  "cerebras",
  "openrouter",
  "kilocode",
  "github-copilot",
  "huggingface",
  "ollama",
  "lmstudio",
  "volcengine",
  "byteplus",
  "synthetic",
  "custom",
  "xai-oauth",
  "minimax-oauth",
  "qwen-oauth",
  "azure-foundry",
  "kimi-coding-cn",
  "minimax-cn",
  "alibaba",
  "alibaba-cn",
  "alibaba-coding-plan",
  "alibaba-coding-plan-cn",
  "alibaba-token-plan",
  "alibaba-token-plan-cn",
  "arcee",
  "deepinfra",
  "fireworks",
  "gmi",
  "meta-ai",
  "nebius-token-factory",
  "novita",
  "nvidia",
  "ollama-cloud",
  "opencode-zen",
  "opencode-go",
  "router",
  "stepfun",
  "tencent-tokenhub",
  "tencent-tokenplan",
  "upstage",
  "xiaomi",
  "actual",
  "commandcode",
  "commandcode-anthropic",
  "ai-gateway",
]);

function hermesProfile(slug: string): HermesProviderProfile | null {
  return HERMES_PROFILES[slug] ?? null;
}

function pickKeyEnvVars(profile: HermesProviderProfile | null): string[] {
  const vars = profile?.env_vars ?? [];
  const keys = vars.filter((v) => !/_BASE_URL$/i.test(v));
  return keys.length > 0 ? keys : vars;
}

function apiFormatFor(slug: string, profile: HermesProviderProfile | null): ProviderRoute["apiFormat"] {
  const mode = profile?.api_mode ?? "";
  if (mode === "anthropic_messages") return "anthropic";
  if (mode === "bedrock_converse") return "anthropic";
  return "openai";
}

function buildRoute(slug: string): ProviderRoute {
  const profile = hermesProfile(slug);
  const keyVars = pickKeyEnvVars(profile);
  const override = LOCAL_OVERRIDES[slug] ?? {};
  const localProviderId = override.localProviderId ?? slug;
  const baseUrl = override.baseUrl ?? profile?.base_url ?? "";
  const apiFormat = override.apiFormat ?? apiFormatFor(slug, profile);
  const authHeader =
    override.authHeader !== undefined
      ? override.authHeader
      : apiFormat === "anthropic"
        ? "x-api-key"
        : apiFormat === "ollama" || apiFormat === "gemini"
          ? null
          : "Authorization";
  const authEnvVar =
    override.authEnvVar !== undefined ? override.authEnvVar : (keyVars[0] ?? null);
  return {
    slug,
    baseUrl,
    apiFormat,
    authHeader,
    extraHeaders: override.extraHeaders ?? {},
    authEnvVar,
    authEnvVars: override.authEnvVar ? [override.authEnvVar, ...keyVars] : keyVars,
    hermesAuthType: profile?.auth_type ?? "api_key",
    localProviderId,
  };
}

/** Route for any Hermes slug or alias. Unknown slugs get a fail-closed row. */
export function getProviderRoute(slug: string): ProviderRoute {
  const normalized = normalizeCatalogProvider(slug);
  return buildRoute(normalized || slug);
}

/** True when the slug is an aggregator: model ids keep the vendor prefix. */
export function isAggregatorSlug(slug: string): boolean {
  return AGGREGATOR_SLUGS.has(normalizeCatalogProvider(slug));
}

/** Slugs whose wire protocol is the Anthropic Messages API. */
export function routeIsAnthropic(slug: string): boolean {
  return getProviderRoute(slug).apiFormat === "anthropic";
}

/** Slugs with no HTTP route here: SDK/OAuth transports Hermes serves natively. */
const CATALOG_ONLY_SLUGS = new Set(["bedrock", "vertex", "moa"]);

/** True when this project can call the provider today (route exists). */
export function routeIsLive(slug: string): boolean {
  const normalized = normalizeCatalogProvider(slug);
  if (CATALOG_ONLY_SLUGS.has(normalized)) return false;
  const route = getProviderRoute(normalized);
  if (route.slug === "custom") return true;
  if (LOCAL_PROVIDER_IDS.has(route.localProviderId)) return true;
  return route.baseUrl.length > 0;
}

/** Every Hermes slug with a local route, in canonical order. */
export function routedSlugs(): string[] {
  const slugs = new Set<string>();
  for (const entry of HERMES_CANONICAL_PROVIDERS) slugs.add(entry.slug);
  for (const slug of Object.keys(HERMES_PROFILES)) slugs.add(slug);
  for (const slug of Object.keys(LOCAL_OVERRIDES)) {
    if (slug !== "github_copilot") slugs.add(slug);
  }
  return [...slugs].filter((slug) => staticCatalog(slug).length > 0 || slug === "custom" || routeIsLive(slug));
}

/** Label for a slug, from Hermes canonical rows or profiles. */
export function routeLabel(slug: string): string {
  return providerLabel(slug);
}

/** Alias names known for a slug (Hermes profile + catalog aliases). */
export function routeAliases(slug: string): string[] {
  return providerCatalogNames(slug);
}
