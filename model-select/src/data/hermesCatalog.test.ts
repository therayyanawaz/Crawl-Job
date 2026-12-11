import { describe, it, expect } from "vitest";
import {
  defaultModelForProvider,
  detectStaticProviderForModel,
  mergeWithLive,
  normalizeCatalogProvider,
  preferredSilentDefault,
  providerGroupForSlug,
  resolveCatalogModel,
  staticCatalog,
  staticCatalogProviders,
  xaiStaticCatalog,
} from "./hermesCatalog.js";
import { HERMES_PROFILES, HERMES_PROVIDER_MODELS } from "./hermesCatalogData.js";
import { getProviderRoute, isAggregatorSlug, routeIsLive } from "./providerRoutes.js";
import { PROVIDERS, pickerRows } from "./providers.js";

describe("Hermes catalog data", () => {
  it("contains canonical providers and the openrouter rows", () => {
    const slugs = staticCatalogProviders();
    expect(slugs.length).toBeGreaterThanOrEqual(35);
    expect(slugs).toContain("openrouter");
    expect(slugs).not.toContain("nous");
    expect(HERMES_PROVIDER_MODELS["openrouter"].length).toBe(45);
    expect(HERMES_PROVIDER_MODELS["openai-codex"]).toEqual([
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
  });

  it("normalizes aliases to canonical slugs", () => {
    // Hermes keeps `openai` as its own chat row; `openai-api` is the Responses row.
    expect(normalizeCatalogProvider("OpenAI")).toBe("openai");
    expect(normalizeCatalogProvider("moonshot")).toBe("kimi-coding");
    expect(normalizeCatalogProvider("")).toBe("");
  });

  it("resolves the silent default for openrouter", () => {
    expect(preferredSilentDefault("openrouter")).toBe("z-ai/glm-5.3");
    expect(defaultModelForProvider("openrouter")).toBe("z-ai/glm-5.3");
  });

  it("detects the provider for a known model id", () => {
    expect(detectStaticProviderForModel("claude-opus-5-5")).toBe("anthropic");
    // `gpt-6-sol` exists in both the Codex and API rows; the first static
    // catalog match wins (openai-api precedes openai-codex in Hermes order).
    expect(detectStaticProviderForModel("gpt-6-sol")).toBe("openai-api");
    expect(detectStaticProviderForModel("no-such-model-xyz")).toBe("");
  });

  it("resolves bare model names against a provider catalog", () => {
    expect(resolveCatalogModel("anthropic", "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(resolveCatalogModel("anthropic", "missing-model")).toBeNull();
  });

  it("finalizes the xAI catalog with the headline model first", () => {
    expect(xaiStaticCatalog()[0]).toBe("grok-4.6");
    expect(xaiStaticCatalog()).toContain("grok-4.5");
  });

  it("keeps live-first providers live-led and others curated-led", () => {
    expect(mergeWithLive("opencode-zen", ["a"], ["b"])).toEqual(["b", "a"]);
    expect(mergeWithLive("openrouter", ["a"], ["b"])).toEqual(["a", "b"]);
  });

  it("knows display groups", () => {
    expect(providerGroupForSlug("alibaba-cn")).toBeTruthy();
  });
});

describe("provider routes", () => {
  it("maps aggregators and direct vendors correctly", () => {
    expect(isAggregatorSlug("openrouter")).toBe(true);
    expect(isAggregatorSlug("anthropic")).toBe(false);
    expect(getProviderRoute("openai-api").localProviderId).toBe("openai");
    expect(getProviderRoute("openai").authEnvVar).toBe("OPENAI_API_KEY");
    expect(getProviderRoute("anthropic").apiFormat).toBe("anthropic");
  });

  it("marks non-HTTP Hermes transports catalog-only", () => {
    for (const slug of ["bedrock", "vertex", "moa"]) {
      expect(routeIsLive(slug), slug).toBe(false);
    }
    expect(routeIsLive("openrouter")).toBe(true);
    expect(routeIsLive("kimi-coding-cn")).toBe(true);
  });

  it("routes the device-code OAuth providers live", () => {
    expect(routeIsLive("nous")).toBe(false);
    expect(routeIsLive("xai-oauth")).toBe(true);
    expect(getProviderRoute("xai-oauth").baseUrl).toBe("https://cli-chat-proxy.grok.com/v1");
    expect(getProviderRoute("xai-oauth").extraHeaders["X-XAI-Token-Auth"]).toBe("xai-grok-cli");
    expect(routeIsLive("minimax-oauth")).toBe(true);
    expect(getProviderRoute("minimax-oauth").baseUrl).toBe("https://api.minimax.io/anthropic");
    expect(routeIsLive("qwen-oauth")).toBe(true);
    expect(getProviderRoute("qwen-oauth").baseUrl).toBe("https://portal.qwen.ai/v1");
    expect(routeIsLive("azure-foundry")).toBe(true);
    expect(getProviderRoute("azure-foundry").authEnvVar).toBe("AZURE_FOUNDRY_API_KEY");
  });

  it("exposes profiles for every routed provider", () => {
    for (const slug of ["novita", "gmi", "deepinfra", "fireworks", "nvidia", "arcee", "stepfun", "xiaomi"]) {
      expect(HERMES_PROFILES[slug]?.base_url, slug).toBeTruthy();
    }
  });
});

describe("PROVIDERS catalog", () => {
  it("covers all Hermes slugs with static rows", () => {
    const ids = new Set(PROVIDERS.map((p) => p.id));
    for (const slug of ["anthropic", "openai", "openai-codex", "openrouter", "moonshot", "kimi-coding-cn", "fireworks", "deepinfra", "actual", "router", "ollama-cloud", "azure-foundry", "qwen-oauth"]) {
      expect(ids.has(slug), slug).toBe(true);
    }
    expect(PROVIDERS.length).toBeGreaterThanOrEqual(50);
  });

  it("labels catalog-only providers and keeps model ids unique", () => {
    expect(PROVIDERS.find((p) => p.id === "nous")).toBeUndefined();
    const moa = PROVIDERS.find((p) => p.id === "moa");
    expect(moa?.description).toContain("catalog only");
    expect(moa?.live).toBe(false);
    const ids = PROVIDERS.flatMap((p) => p.models.map((m) => m.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(500);
  });
});

describe("picker screen (Hermes first screen)", () => {
  it("starts with the exact Hermes rows in order", () => {
    const rows = pickerRows().map((r) => r.name);
    expect(rows.slice(0, 25)).toEqual([
      "Fireworks AI (OpenAI-compatible direct model API)",
      "OpenRouter (Pay-per-use API aggregator)",
      "Mixture of Agents (named presets; aggregator acts after reference models) (catalog only)",
      "NovitaAI (Cloud: Model API, Agent Sandbox, GPU Cloud)",
      "LM Studio (Local desktop app with built-in model server)",
      "Anthropic (Claude models via API key or Claude Code)",
      "OpenAI \u25b8 (ChatGPT/Codex subscription or direct OpenAI API)", "Qwen \u25b8 (Qwen Cloud / DashScope, Coding Plan, Token Plan & Qwen CLI OAuth)", "xAI Grok \u25b8 (Direct API or SuperGrok / Premium+ OAuth)",
      "Xiaomi MiMo (MiMo-V2.5 and V2 models: pro, omni, flash)",
      "Tencent Hy \u25b8 (Hy4 / Hy3 via TokenHub & TokenPlan)",
      "NVIDIA NIM (Nemotron models via build.nvidia.com or local NIM)",
      "Hugging Face Inference Providers",
      "Google AI Studio (Native Gemini API)",
      "Google Vertex AI (Gemini via GCP; OAuth2 service account or ADC, GCP billing/quotas) (catalog only)",
      "DeepSeek (V3, R1, coder, direct API)",
      "Z.AI / GLM (Zhipu direct API)",
      "Kimi / Moonshot \u25b8 (Coding Plan, Moonshot global & China endpoints)",
      "StepFun Step Plan (Agent / coding models via Step Plan API)",
      "MiniMax \u25b8 (Global, OAuth Coding Plan & China endpoints)",
      "Ollama Cloud (Cloud-hosted open models, ollama.com)",
      "Arcee AI (Trinity models, direct API)",
      "GMI Cloud (Multi-model direct API)",
      "Kilo Code (Kilo Gateway API)",
      "OpenCode \u25b8 (Zen pay-as-you-go or Go subscription)",
    ]);
  });
  it("folds groups with the triangle marker", () => {
    const rows = pickerRows();
    const openai = rows.find((r) => r.value === "group:openai");
    expect(openai?.name).toBe("OpenAI \u25b8 (ChatGPT/Codex subscription or direct OpenAI API)");
    expect(openai?.members).toEqual(["openai-codex", "openai"]);
    expect(rows.find((r) => r.value === "group:kimi")?.members).toEqual(["kimi-coding", "kimi-coding-cn"]);
    expect(rows.find((r) => r.value === "group:qwen")?.members).toEqual(["alibaba", "qwen-oauth"]);
  });
});

