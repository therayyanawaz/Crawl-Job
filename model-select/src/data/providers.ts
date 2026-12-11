// Provider list for the interactive picker and the `list` command.
//
// The rows come from the Hermes catalog (hermesCatalogData.ts): every
// Hermes provider slug with a static model row, in Hermes canonical
// order, mapped onto this project's routes by providerRoutes.ts.
// A few project-only providers that Hermes does not carry as named
// providers (Google direct, Groq, Cerebras, Volcano/BytePlus, Synthetic,
// GitHub Copilot, local Ollama) keep their small verified lists below.
//
// Model ID shapes:
//   - direct vendor:  "<provider>/<bare-model>" (bridge strips segment 1)
//   - aggregator:     "<gateway>/<vendor>/<model>" (bridge keeps the rest)

import {
  HERMES_CANONICAL_PROVIDERS,
  HERMES_OPENROUTER_MODELS,
  HERMES_PROFILES,
  HERMES_VERCEL_MODELS,
  type HermesProviderProfile,
} from "./hermesCatalogData.js";
import { staticCatalog, xaiStaticCatalog, normalizeCatalogProvider, listedCanonicalProviders, groupCatalogProviders, providerGroupForSlug } from "./hermesCatalog.js";
import { getProviderRoute, isAggregatorSlug, routeIsLive } from "./providerRoutes.js";

export type AuthType = "api_key" | "oauth" | "none";

export interface ModelDefinition {
  id: string;
  label: string;
}

export interface ProviderDefinition {
  id: string;
  label: string;
  /** Hermes `tui_desc`: the long picker text, or "" for project-only rows. */
  description: string;
  authType: AuthType;
  authEnvVar: string | null;
  authInstructions: string;
  models: ModelDefinition[];
  /** Hermes slug this row was built from (equals `id` for direct vendors). */
  hermesSlug: string;
  /** Hermes auth_type, verbatim (api_key, oauth_external, aws_sdk, ...). */
  hermesAuthType: string;
  /** Base URL this project calls; "" for catalog-only rows. */
  baseUrl: string;
  /** True when the runtime bridge can call this provider today. */
  live: boolean;
}

export interface ProviderSection {
  title: string;
  providerIds: string[];
}

function bareLabel(bare: string, description?: string): string {
  const pretty = bare
    .replace(/:free$/, " (free)")
    .replace(/-/g, " ")
    .trim();
  const titled = pretty.replace(/\b\w/g, (c) => c.toUpperCase());
  return description ? `${titled} — ${description}` : titled;
}

function modelIdFor(slug: string, bare: string): string {
  const route = getProviderRoute(slug);
  const prefix = isAggregatorSlug(slug) ? slug : route.localProviderId;
  return `${prefix}/${bare}`;
}

function descriptionsFor(slug: string): Map<string, string> {
  const out = new Map<string, string>();
  if (slug === "openrouter") {
    for (const m of HERMES_OPENROUTER_MODELS) out.set(m.id, m.description);
  }
  if (slug === "ai-gateway") {
    for (const m of HERMES_VERCEL_MODELS) out.set(m.id, m.description);
  }
  return out;
}

function authTypeFor(slug: string, authEnvVar: string | null): AuthType {
  if (slug === "openai-codex" || slug === "xai-oauth" || slug === "minimax-oauth" || slug === "qwen-oauth") return "oauth";
  if (authEnvVar) return "api_key";
  return "none";
}

function authInstructionsFor(slug: string, profile: HermesProviderProfile | null, authEnvVar: string | null): string {
  if (slug === "openai-codex") {
    return "Run `model-select login` and enter the device code at https://auth.openai.com/codex/device — no API key needed.";
  }
  if (slug === "qwen-oauth") return "Qwen OAuth was discontinued on 2026-04-15 and current Qwen CLI no longer creates ~/.qwen/oauth_creds.json. Pick an API-key provider instead: Alibaba Cloud (Token Plan), Alibaba Cloud (Coding Plan) or Qwen Cloud.";
  if (slug === "bedrock") return "Uses your AWS SDK credentials (IAM role or AWS keys in the environment).";
  if (slug === "vertex") return "Uses Google Cloud ADC / service-account credentials, not a static key.";
  if (slug === "moa") return "Mixture of Agents runs in Hermes, not over plain HTTP. This project has no MoA route yet, so the run stops here instead of spending a key.";
  if (slug === "azure-foundry") return "Enter your Azure Foundry endpoint and API key (stored as AZURE_FOUNDRY_API_KEY; endpoint as AZURE_FOUNDRY_BASE_URL).";
  if (slug === "xai-oauth") return "Sign in to xAI Grok OAuth (SuperGrok / Premium+) with the browser device code — no API key needed.";
  if (slug === "minimax-oauth") return "MiniMax OAuth device-code sign-in on the MiniMax portal — no API key needed.";
  if (slug === "custom") {
    return "Enter the base URL of your own OpenAI- or Anthropic-compatible server. The key is optional for local servers.";
  }
  if (profile?.signup_url) {
    return `Get your key at ${profile.signup_url} (stored as ${authEnvVar ?? "the provider key"}).`;
  }
  if (profile?.description) return profile.description;
  if (authEnvVar) return `Set ${authEnvVar} or paste the key when asked.`;
  if (slug === "vertex") return "Uses Google Cloud ADC / service-account credentials, not a static key.";
  if (slug === "ollama" || slug === "lmstudio") return "No API key needed. Make sure the local server is running.";
  return "No API key needed for this provider.";
}

function buildFromHermes(slug: string): ProviderDefinition | null {
  // `moonshot` is a Hermes alias of kimi-coding; keep its row addressable
  // under its own id so saved configs with MODEL_ID=moonshot/<model> work.
  const normalized = slug === "moonshot" ? slug : normalizeCatalogProvider(slug);
  const bareModels =
    normalized === "xai" || normalized === "xai-oauth" ? xaiStaticCatalog() : staticCatalog(normalized);
  if (bareModels.length === 0) return null;
  const route = getProviderRoute(normalized === "moonshot" ? "kimi-coding" : normalized);
  const profile = HERMES_PROFILES[normalized] ?? null;
  const canonical = HERMES_CANONICAL_PROVIDERS.find((p) => p.slug === normalized) ?? null;
  const descriptions = descriptionsFor(normalized);
  const authEnvVar = route.authEnvVar;
  const catalogOnly = !routeIsLive(normalized === "moonshot" ? "kimi-coding" : normalized);
  return {
    id: normalized === "moonshot" ? "moonshot" : (route.localProviderId === normalized || isAggregatorSlug(normalized) ? normalized : route.localProviderId),
    label: displayLabel(normalized, profile),
    description: canonical ? (catalogOnly ? `${canonical.tui_desc} (catalog only)` : canonical.tui_desc) : "",
    authType: authTypeFor(normalized, authEnvVar),
    authEnvVar,
    authInstructions: authInstructionsFor(normalized, profile, authEnvVar),
    models: bareModels.map((bare) => ({
      id: normalized === "moonshot" ? `moonshot/${bare}` : modelIdFor(normalized, bare),
      label: bareLabel(bare, descriptions.get(bare) || undefined),
    })),
    hermesSlug: normalized === "moonshot" ? "kimi-coding" : normalized,
    hermesAuthType: route.hermesAuthType,
    baseUrl: route.baseUrl,
    live: !catalogOnly,
  };
}

function labelOf(slug: string): string {
  const canonical = HERMES_CANONICAL_PROVIDERS.find((p) => p.slug === slug);
  if (canonical) return canonical.label;
  if (slug === "moonshot") return "Moonshot (Kimi API)";
  return HERMES_PROFILES[slug]?.display_name ?? slug;
}

/** Display label: canonical Hermes label first, profile name second. */
function displayLabel(slug: string, profile: HermesProviderProfile | null): string {
  return labelOf(slug) || profile?.display_name || slug;
}

function descriptionFor(id: string): string {
  if (id === "google") return "Google AI Studio (Native Gemini API)";
  const canonical = HERMES_CANONICAL_PROVIDERS.find((p) => p.slug === id);
  if (canonical) return routeIsLive(id) ? canonical.tui_desc : `${canonical.tui_desc} (catalog only)`;
  return "";
}

/** Project-only rows Hermes does not carry as named providers. */
function localExtra(
  id: string,
  label: string,
  authEnvVar: string | null,
  authInstructions: string,
  models: Array<[string, string]>,
): ProviderDefinition {
  const route = getProviderRoute(id);
  const canonical = HERMES_CANONICAL_PROVIDERS.find((p) => p.slug === id) ?? null;
  const description = canonical ? (routeIsLive(id) ? canonical.tui_desc : `${canonical.tui_desc} (catalog only)`) : descriptionFor(id);
  const labelX = label;
  return {
    id,
    label: labelX,
    description,
    authType: authEnvVar ? "api_key" : "none",
    authEnvVar,
    authInstructions,
    models: models.map(([bare, text]) => ({ id: `${id}/${bare}`, label: text })),
    hermesSlug: id,
    hermesAuthType: route.hermesAuthType,
    baseUrl: route.baseUrl,
    live: routeIsLive(id),
  };
}

const LOCAL_EXTRAS: ProviderDefinition[] = [
  localExtra("google", "Google AI Studio", "GEMINI_API_KEY", "Get your key at https://aistudio.google.com/app/apikey", [
    ["gemini-3.8-flash", "Gemini 3.8 Flash (GA)"],
    ["gemini-3.6-flash", "Gemini 3.6 Flash"],
    ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite (Fastest)"],
    ["gemini-3.1-pro-preview", "Gemini 3.1 Pro Preview"],
  ]),
  localExtra("mistral", "Mistral", "MISTRAL_API_KEY", "Get your key at https://console.mistral.ai", [
    ["mistral-large-latest", "Mistral Large (Latest)"],
    ["mistral-small-latest", "Mistral Small (Latest)"],
  ]),
  localExtra("groq", "Groq (Fast Inference)", "GROQ_API_KEY", "Get your key at https://console.groq.com/keys", [
    ["openai/gpt-oss-120b", "GPT-OSS 120B (Groq)"],
    ["openai/gpt-oss-20b", "GPT-OSS 20B (Groq)"],
    ["qwen/qwen3.8-27b", "Qwen3.8 27B (Groq, preview)"],
  ]),
  localExtra("cerebras", "Cerebras (Fast Inference)", "CEREBRAS_API_KEY", "Get your key at https://cloud.cerebras.ai", [
    ["gpt-oss-120b", "GPT-OSS 120B (Cerebras)"],
    ["qwen-3.8-27b", "Qwen 3.8 27B (Cerebras)"],
  ]),
  localExtra("volcengine", "Volcano Engine / BytePlus (Doubao)", "VOLCENGINE_API_KEY", "Get your key at https://console.volcengine.com", [
    ["doubao-seed-2-0-lite-260428", "Doubao Seed 2.0 Lite"],
    ["glm-5-2-260617", "GLM-5.2 (Volcano)"],
    ["kimi-k3-1-pro-261024", "Kimi K3.1 Pro (Volcano)"],
  ]),
  localExtra("byteplus", "BytePlus (Doubao)", "BYTEPLUS_API_KEY", "Get your key at https://console.byteplus.com", [
    ["dola-seed-2-1-turbo-260628", "BytePlus Dola Seed 2.1 Turbo"],
    ["seed-2-0-lite-260428", "BytePlus Seed 2.0 Lite"],
    ["glm-5-2-260617", "BytePlus GLM-5.2"],
  ]),
  localExtra("synthetic", "Synthetic", "HF_TOKEN", "Get your token at https://synthetic.new", [
    ["syn:large:text", "Synthetic Large Text (rotates current best)"],
  ]),
  localExtra(
    "github-copilot",
    "GitHub Copilot",
    "GITHUB_TOKEN",
    "Sign in with a GitHub token that has Copilot access: https://github.com/login/device or a PAT from https://github.com/settings/tokens — the app exchanges it for a Copilot token automatically.",
    [
      ["claude-sonnet-5.5", "Claude Sonnet 5.5 (Copilot)"],
      ["gpt-6.2-sol", "GPT-6.2 Sol (Copilot)"],
      ["gemini-3.8-flash", "Gemini 3.8 Flash (Copilot)"],
    ],
  ),
  localExtra("ollama", "Ollama (Local, No API Key)", null, "Install Ollama from https://ollama.ai and run `ollama serve`", [
    ["qwen3.5", "Qwen3.5 9B (Local, tools + vision)"],
    ["qwen3.5:27b", "Qwen3.5 27B (Local)"],
    ["qwen3.8:27b", "Qwen3.8 27B (Local)"],
    ["llama3.3", "Llama 3.3 (Local)"],
    ["gpt-oss", "GPT-OSS (Local)"],
    ["mistral", "Mistral (Local)"],
    ["deepseek-r1", "DeepSeek R1 (Local)"],
  ]),
  localExtra("lmstudio", "LM Studio (Local, No API Key)", null, "Download LM Studio from https://lmstudio.ai and start the local server", [
    ["minimax/minimax-m2", "MiniMax M2 (LM Studio)"],
    ["meta/llama-3.3-70b", "Llama 3.3 70B (LM Studio)"],
    ["qwen/qwen3.5-9b", "Qwen3.5 9B (LM Studio)"],
  ]),
  localExtra("custom", "Custom server (OpenAI or Anthropic style)", "CUSTOM_API_KEY", "Enter the base URL of your own OpenAI- or Anthropic-compatible server. The key is optional for local servers.", [
    ["manual", "Custom server — type or fetch a model name"],
  ]),
];

/** Providers Hermes serves live-only; the picker lists their catalog row here. */
const CATALOG_ONLY_MODEL_ROWS: Record<string, Array<[string, string]>> = {
  deepinfra: [["deepseek-ai/DeepSeek-V4-Flash", "DeepSeek V4 Flash (DeepInfra)"]],
  actual: [["main", "Actual main model"]],
  router: [["gpt-5.4-mini", "GPT-5.4 Mini (Router default)"]],
  "ollama-cloud": [["qwen3.5", "Qwen3.5 (Ollama Cloud)"]],
  "azure-foundry": [["gpt-5.5", "GPT-5.5 (Azure Foundry)"]],
  "qwen-oauth": [["qwen3.8-max", "Qwen3.8 Max (Qwen OAuth)"]],
};

function catalogOnlyRow(slug: string): ProviderDefinition {
  const models = CATALOG_ONLY_MODEL_ROWS[slug];
  const extra = LOCAL_EXTRAS.find((p) => p.id === slug);
  const base = extra ?? buildFromHermes(slug);
  if (base) return base;
  const route = getProviderRoute(slug);
  return {
    id: slug,
    label: labelOf(slug),
    description: descriptionFor(slug),
    authType: route.authEnvVar ? "api_key" : "none",
    authEnvVar: route.authEnvVar,
    authInstructions: authInstructionsFor(slug, HERMES_PROFILES[slug] ?? null, route.authEnvVar),
    models: models.map(([bare, text]) => ({ id: `${slug}/${bare}`, label: text })),
    hermesSlug: slug,
    hermesAuthType: route.hermesAuthType,
    baseUrl: route.baseUrl,
    live: routeIsLive(slug),
  };
}

function buildProviders(): ProviderDefinition[] {
  const out: ProviderDefinition[] = [];
  const seen = new Set<string>();
  const push = (def: ProviderDefinition | null) => {
    if (!def || seen.has(def.id)) return;
    seen.add(def.id);
    out.push(def);
  };
  for (const entry of HERMES_CANONICAL_PROVIDERS) {
    if (entry.slug === "lmstudio") continue; // local extra below carries the models
    push(buildFromHermes(entry.slug));
  }
  // Project-only Hermes rows with no canonical entry (moonshot alias row,
  // alibaba regional/plans, misc gateways) — built from the static catalog.
  for (const slug of Object.keys(HERMES_PROFILES)) {
    if (!HERMES_CANONICAL_PROVIDERS.some((p) => p.slug === slug)) push(buildFromHermes(slug));
  }
  for (const slug of ["moonshot", "fireworks", "ollama-cloud", "actual", "deepinfra", "router", "azure-foundry", "qwen-oauth"]) {
    push(buildFromHermes(slug));
  }
  for (const extra of LOCAL_EXTRAS) push(extra);
  for (const slug of Object.keys(CATALOG_ONLY_MODEL_ROWS)) push(catalogOnlyRow(slug));
  return out;
}

export const PROVIDERS: ProviderDefinition[] = buildProviders();

function section(title: string, ids: string[]): ProviderSection {
  const available = new Set(PROVIDERS.map((p) => p.id));
  return { title, providerIds: ids.filter((id) => available.has(id)) };
}

export const PROVIDER_SECTIONS: ProviderSection[] = [];

/**
 * Hermes picker rows, exactly as the Hermes TUI shows them:
 * `listed_canonical_providers()` order folded by `group_providers()`.
 * Each row is either a single provider or a `▸` group. Crawl-Job-only
 * providers with no Hermes canonical row are appended after, in the
 * order they were built, so no Hermes row moves.
 */
export interface ProviderPickerRow {
  kind: "single" | "group";
  /** Provider id for singles; group id (`group:<id>`) for groups. */
  value: string;
  /** Display text: Hermes `tui_desc` for singles, `<label> (…)` for groups. */
  name: string;
  label: string;
  description: string;
  members: string[];
}

export function pickerRows(): ProviderPickerRow[] {
  const bySlug = new Map(PROVIDERS.map((p) => [p.hermesSlug, p]));
  const byId = new Map(PROVIDERS.map((p) => [p.id, p]));
  const listedSlugs = listedCanonicalProviders().map((r) => r.slug);
  // Hermes core has no google row; the user's screen shows Google AI Studio
  // between Hugging Face and Google Vertex AI. Insert it there.
  const withGoogle: string[] = [];
  for (const slug of listedSlugs) {
    withGoogle.push(slug);
    if (slug === "huggingface") withGoogle.push("google");
  }
  if (!withGoogle.includes("google")) withGoogle.push("google");
  const present = withGoogle.filter((slug) => bySlug.has(slug) || slug === "google");
  const folded = groupCatalogProviders(present);
  const rows: ProviderPickerRow[] = [];
  for (const row of folded) {
    if (row.kind === "single") {
      const provider = bySlug.get(row.slug) ?? byId.get(row.slug);
      if (!provider) continue;
      rows.push({ kind: "single", value: provider.id, name: provider.description || provider.label, label: provider.label, description: provider.description, members: [provider.id] });
    } else {
      rows.push({ kind: "group", value: `group:${row.groupId}`, name: `${row.label} ▸ (${row.description})`, label: row.label, description: row.description, members: row.members.map((slug) => byId.get(slug)?.id ?? bySlug.get(slug)?.id ?? slug) });
    }
  }
  const covered = new Set(rows.flatMap((r) => r.members));
  for (const provider of PROVIDERS) {
    if (covered.has(provider.id)) continue;
    rows.push({ kind: "single", value: provider.id, name: provider.description || provider.label, label: provider.label, description: provider.description, members: [provider.id] });
  }
  return rows;
}

/** True when this provider belongs to a Hermes `▸` group. */
export function providerInGroup(providerId: string): boolean {
  const provider = PROVIDERS.find((p) => p.id === providerId);
  const slug = provider?.hermesSlug ?? providerId;
  return providerGroupForSlug(slug) !== "";
}

export function getProviderById(providerId: string): ProviderDefinition | undefined {
  const direct = PROVIDERS.find((provider) => provider.id === providerId);
  if (direct) return direct;
  const slug = normalizeCatalogProvider(providerId);
  return PROVIDERS.find((provider) => provider.hermesSlug === slug || provider.id === slug);
}

export function getModelById(providerId: string, modelId: string): ModelDefinition | undefined {
  const provider = getProviderById(providerId);
  if (!provider) return undefined;
  const found = provider.models.find((model) => model.id === modelId);
  if (found) return found;
  // Saved configs may hold an alias-prefixed id; resolve via the Hermes slug.
  const bare = modelId.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
  return provider.models.find((model) => model.id.endsWith(`/${bare}`));
}
