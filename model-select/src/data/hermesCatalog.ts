// Catalog engine: provider and model selection logic (data only).
// + `providers/` (MIT License; see LICENSE-HERMES.md).
//
// Hermes keeps three sources of truth, in this order, for every provider:
//   1. the live model list from the provider's own API (`provider_model_ids`),
//   2. the static curated catalog (`_PROVIDER_MODELS`, `static_catalog`),
//   3. plugin provider profiles (`ProviderProfile.static_models` /
//      `fallback_models`) for providers with no built-in row.
//
// This module ports that behavior to this project's shapes:
//   - `listCatalogProviders`    <- static_catalog_providers + CANONICAL_PROVIDERS
//   - `groupCatalogProviders`   <- group_providers (display-only fold)
//   - `normalizeCatalogProvider`<- normalize_provider (+ _PROVIDER_ALIASES)
//   - `providerLabel`           <- provider_label
//   - `defaultModelForProvider` <- get_default_model_for_provider
//   - `preferredSilentDefault`  <- get_preferred_silent_default_model
//   - `detectProviderForModel`  <- detect_provider_for_model
//   - `mergeModelLists` / `liveFirstMerge` <- _merge_unique + picker merge rules
//   - `resolveCatalogModel`     <- _resolve_static_model_alias
//
// Live fetching, disk caching, credential fingerprints and the models.dev
// merge stay at the call sites where the transport already lives
// (`fetchProviderModels` in this file is the small, shared probe).

import {
  HERMES_CANONICAL_PROVIDERS,
  HERMES_OPENROUTER_MODELS,
  HERMES_PROVIDER_ALIASES,
  HERMES_PROVIDER_GROUPS,
  HERMES_PROVIDER_MODELS,
  HERMES_PREFERRED_SILENT_DEFAULT_MODEL,
  HERMES_MANIFEST_DEFAULTS,
  HERMES_PROFILES,
  HERMES_LIVE_FIRST_PROVIDERS,
  HERMES_MODELS_DEV_PREFERRED,
  HERMES_SILENT_DEFAULT_PROVIDERS,
  HERMES_XAI_STATIC_FALLBACK,
  HERMES_XAI_CURATED_EXTRAS,
  HERMES_XAI_TOP_MODEL,
  type HermesProviderProfile,
} from "./hermesCatalogData.js";

export interface CatalogProviderRow {
  slug: string;
  label: string;
  description: string;
  /** Hermes `tui_desc` (longer picker text). */
  tuiDesc: string;
  profile: HermesProviderProfile | null;
  listed: boolean;
}

export type CatalogGroupRow =
  | { kind: "single"; slug: string }
  | { kind: "group"; groupId: string; label: string; description: string; members: string[] };

/** Slug -> group id reverse index (Hermes `_SLUG_TO_GROUP`). */
export const SLUG_TO_GROUP: Record<string, string> = Object.fromEntries(
  Object.entries(HERMES_PROVIDER_GROUPS).flatMap(([gid, group]) =>
    group.members.map((slug) => [slug, gid] as const),
  ),
);

/** Hermes `provider_group_for_slug`. */
export function providerGroupForSlug(slug: string): string {
  return SLUG_TO_GROUP[(slug ?? "").trim().toLowerCase()] ?? "";
}

/**
 * Hermes `static_catalog_providers`: every provider with a static catalog
 * row — built-ins plus profile-only providers, inserted before the earliest
 * built-in that follows them in CANONICAL_PROVIDERS (else appended).
 */
export function staticCatalogProviders(): string[] {
  const rows = Object.keys(HERMES_PROVIDER_MODELS);
  const canonicalIndex = new Map(HERMES_CANONICAL_PROVIDERS.map((p, i) => [p.slug, i]));
  for (const profile of Object.values(HERMES_PROFILES)) {
    const hasModels = (profile.static_models?.length ?? 0) > 0 || (profile.fallback_models?.length ?? 0) > 0;
    if (!hasModels || rows.includes(profile.name)) continue;
    const pos = canonicalIndex.get(profile.name);
    const later = rows.findIndex((slug) => pos !== undefined && (canonicalIndex.get(slug) ?? -1) > pos);
    if (later >= 0) rows.splice(later, 0, profile.name);
    else rows.push(profile.name);
  }
  return rows;
}

/**
 * Hermes `listed_canonical_providers`: CANONICAL_PROVIDERS minus profiles a
 * user has not opted into (`hidden`). Typed paths keep the full table.
 */
export function listedCanonicalProviders(): CatalogProviderRow[] {
  return HERMES_CANONICAL_PROVIDERS
    .map((entry) => {
      const profile = HERMES_PROFILES[entry.slug] ?? null;
      return {
        slug: entry.slug,
        label: entry.label,
        description: profile?.description
          ? profile.description
          : entry.tui_desc,
        tuiDesc: entry.tui_desc,
        profile,
        listed: !(profile?.hidden ?? false),
      };
    })
    .filter((row) => row.listed);
}

/** Display label for a slug (Hermes `_PROVIDER_LABELS` + `provider_label`). */
export function providerLabel(slug: string | null | undefined): string {
  const normalized = normalizeCatalogProvider(slug);
  if (!normalized) return "";
  const canonical = HERMES_CANONICAL_PROVIDERS.find((p) => p.slug === normalized);
  if (canonical) return canonical.label;
  const profile = HERMES_PROFILES[normalized];
  if (profile?.display_name) return profile.display_name;
  if (normalized === "custom") return "Custom endpoint";
  return normalized;
}

/**
 * Hermes `normalize_provider`: lower-case, trim, then resolve one alias hop
 * through `_PROVIDER_ALIASES`. Returns "" for empty input.
 */
export function normalizeCatalogProvider(provider: string | null | undefined): string {
  const key = (provider ?? "").trim().toLowerCase();
  if (!key) return "";
  return HERMES_PROVIDER_ALIASES[key] ?? (HERMES_PROFILES[key] ? key : key);
}

/** Hermes `_provider_catalog_names`: slug plus its profile aliases. */
export function providerCatalogNames(provider: string): string[] {
  const normalized = normalizeCatalogProvider(provider);
  const profile = HERMES_PROFILES[normalized];
  const names = new Set<string>([normalized]);
  for (const alias of profile?.aliases ?? []) names.add(alias.toLowerCase());
  for (const [alias, target] of Object.entries(HERMES_PROVIDER_ALIASES)) {
    if (target === normalized) names.add(alias);
  }
  return [...names];
}

/**
 * Hermes `static_catalog`: curated ids for a provider — its built-in row,
 * else the bound profile's `static_models`.
 */
export function staticCatalog(provider: string): string[] {
  const normalized = normalizeCatalogProvider(provider);
  if (normalized in HERMES_PROVIDER_MODELS) return [...HERMES_PROVIDER_MODELS[normalized]];
  const profile = HERMES_PROFILES[normalized];
  if (profile?.static_models && profile.static_models.length > 0) return [...profile.static_models];
  return profile?.fallback_models ? [...profile.fallback_models] : [];
}

/** Hermes `_xai_finalize_catalog`: extras after the pinned headline model. */
export function finalizeXaiCatalog(ids: string[]): string[] {
  const out = [...ids];
  for (const extra of HERMES_XAI_CURATED_EXTRAS) {
    if (!out.includes(extra)) {
      out.splice(out[0] === HERMES_XAI_TOP_MODEL ? 1 : out.length, 0, extra);
    }
  }
  if (out.includes(HERMES_XAI_TOP_MODEL)) {
    return [HERMES_XAI_TOP_MODEL, ...out.filter((m) => m !== HERMES_XAI_TOP_MODEL)];
  }
  return out;
}

/** Hermes `_xai_curated_models` offline floor: the static fallback list. */
export function xaiStaticCatalog(): string[] {
  return finalizeXaiCatalog([...HERMES_XAI_STATIC_FALLBACK]);
}

/**
 * Hermes `get_preferred_silent_default_model`: the cost-safe catalog-labeled
 * default, used only inside the silent-default flow.
 */
export function preferredSilentDefault(provider = "openrouter"): string {
  const normalized = normalizeCatalogProvider(provider);
  return (
    HERMES_MANIFEST_DEFAULTS[normalized] ??
    HERMES_MANIFEST_DEFAULTS[provider] ??
    HERMES_PREFERRED_SILENT_DEFAULT_MODEL
  );
}

/**
 * Hermes `get_default_model_for_provider`: the silent default for a
 * provider when the user never picked a model. For silent-default
 * providers (OpenRouter) it is the cost-safe catalog default when
 * that model is in the catalog (or the catalog is empty).
 */
export function defaultModelForProvider(provider: string): string {
  const normalized = normalizeCatalogProvider(provider);
  const models = normalized === "xai" || normalized === "xai-oauth" ? xaiStaticCatalog() : staticCatalog(normalized);
  if (HERMES_SILENT_DEFAULT_PROVIDERS.includes(normalized)) {
    const preferred = preferredSilentDefault(normalized);
    if (preferred && (models.includes(preferred) || models.length === 0)) return preferred;
  }
  if (models.length > 0) return models[0];
  const profile = HERMES_PROFILES[normalized];
  if (profile?.auth_type === "oauth_external" && profile?.supports_model_listing === false) {
    return profile.fallback_models?.[0] ?? "";
  }
  return "";
}

/** Hermes `_merge_unique`: order-preserving, case-insensitive dedupe. */
export function mergeUnique(primary: string[], secondary: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...primary, ...secondary]) {
    const key = String(item).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Hermes picker merge rule: live-first providers (opencode-zen/go, meta-ai)
 * lead with the live list; every other provider keeps curated-first so a
 * deliberately surfaced newest model stays on top.
 */
export function mergeWithLive(provider: string, curated: string[], live: string[]): string[] {
  const normalized = normalizeCatalogProvider(provider);
  if (HERMES_LIVE_FIRST_PROVIDERS.includes(normalized)) return mergeUnique(live, curated);
  return mergeUnique(curated, live);
}

/** Hermes `_MODELS_DEV_PREFERRED` membership. */
export function isModelsDevPreferred(provider: string): boolean {
  return HERMES_MODELS_DEV_PREFERRED.includes(normalizeCatalogProvider(provider));
}

/**
 * Hermes `group_providers`: fold a flat ordered slug list into picker rows.
 * A group row appears at the position of its first present member; member
 * order follows PROVIDER_GROUPS. Display only — slugs stay addressable.
 */
export function groupCatalogProviders(slugs: string[]): CatalogGroupRow[] {
  const present = new Set(slugs.map((s) => (s ?? "").trim().toLowerCase()).filter(Boolean));
  const groupMembers: Record<string, string[]> = {};
  for (const [gid, group] of Object.entries(HERMES_PROVIDER_GROUPS)) {
    groupMembers[gid] = group.members.filter((m) => present.has(m));
  }
  const rows: CatalogGroupRow[] = [];
  const seen = new Set<string>();
  const emitted = new Set<string>();
  for (const raw of slugs) {
    const slug = (raw ?? "").trim().toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const gid = SLUG_TO_GROUP[slug] ?? "";
    if (!gid) {
      rows.push({ kind: "single", slug });
      continue;
    }
    if (emitted.has(gid)) continue;
    emitted.add(gid);
    const members = groupMembers[gid] ?? [slug];
    if (members.length <= 1) {
      rows.push({ kind: "single", slug: members[0] });
    } else {
      const group = HERMES_PROVIDER_GROUPS[gid];
      rows.push({ kind: "group", groupId: gid, label: group.label, description: group.description, members });
    }
  }
  return rows;
}

/** Hermes `_model_dedup_key` shape: lower-case last vendor segment. */
export function modelDedupKey(modelId: string): string {
  const bare = modelId.split(":")[0];
  const parts = bare.split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? bare).toLowerCase();
}

/**
 * Hermes `detect_static_provider_for_model`: find the provider whose static
 * catalog owns a model id (exact, then `-900k` suffix form, then bare-name
 * match). Returns "" when nothing matches.
 */
export function detectStaticProviderForModel(
  modelName: string,
  currentProvider = "",
): string {
  const name = (modelName ?? "").trim();
  if (!name) return "";
  const nameLower = name.toLowerCase();
  const providers = staticCatalogProviders();
  const ordered = currentProvider
    ? [normalizeCatalogProvider(currentProvider), ...providers.filter((p) => p !== normalizeCatalogProvider(currentProvider))]
    : providers;

  const matchIn = (provider: string): string | null => {
    const catalog = provider === "xai" || provider === "xai-oauth" ? xaiStaticCatalog() : staticCatalog(provider);
    if (catalog.some((m) => m.toLowerCase() === nameLower)) return name;
    const suffixed = catalog.find((m) => m.toLowerCase() === `${nameLower}-900k`);
    if (suffixed) return suffixed;
    const bare = catalog.find((m) => modelDedupKey(m) === modelDedupKey(name));
    return bare ?? null;
  };

  for (const provider of ordered) {
    if (matchIn(provider)) return provider;
  }
  return "";
}

/**
 * Hermes `_resolve_static_model_alias`: resolve a bare or short model name
 * against one provider's static catalog. Exact match wins; then the
 * `-900k` variant unwraps to its base id; then a unique bare-name match.
 */
export function resolveCatalogModel(provider: string, modelName: string): string | null {
  const name = (modelName ?? "").trim();
  if (!name) return null;
  const catalog = normalizeCatalogProvider(provider) === "xai" || normalizeCatalogProvider(provider) === "xai-oauth"
    ? xaiStaticCatalog()
    : staticCatalog(provider);
  const lower = name.toLowerCase();
  const exact = catalog.find((m) => m.toLowerCase() === lower);
  if (exact) return exact;
  if (lower.endsWith("-900k")) {
    const base = catalog.find((m) => m.toLowerCase() === lower.slice(0, -5));
    if (base) return base;
  }
  const bareMatches = catalog.filter((m) => modelDedupKey(m) === modelDedupKey(name));
  return bareMatches.length === 1 ? bareMatches[0] : null;
}

/** Hermes `_is_openai_fast_model` / `model_supports_fast_mode` prefix rule. */
export function modelSupportsFastMode(modelId: string): boolean {
  const bare = (modelId ?? "").split("/").pop()?.replace(/-900k$/, "") ?? "";
  return /^(gpt-|o1|o3|o4)/i.test(bare);
}

/** Hermes `_openrouter_model_is_free` / `_ai_gateway_model_is_free` ($0 pricing). */
export function openRouterModelIsFree(modelId: string): boolean {
  return HERMES_OPENROUTER_MODELS.some((m) => m.id === modelId && m.description === "free");
}

export interface LiveModelsResult {
  ok: boolean;
  models: string[];
  message: string;
}

export interface LiveModelsOptions {
  apiKey?: string | null;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * The live half of Hermes `provider_model_ids`: ask the provider's own
 * `/models` address with its own auth. OpenAI-style lists return
 * `{ data: [...] }`; Anthropic-style lists return `{ data: [...] }` too.
 * Never throws; callers fall back to the static catalog on `ok: false`.
 */
export async function fetchProviderModels(
  provider: string,
  options: LiveModelsOptions = {},
): Promise<LiveModelsResult> {
  const normalized = normalizeCatalogProvider(provider);
  const profile = HERMES_PROFILES[normalized];
  if (profile?.supports_model_listing === false) {
    return { ok: false, models: [], message: `${providerLabel(normalized)} does not list models over HTTP.` };
  }
  const baseUrl = (options.baseUrl ?? profile?.base_url ?? "").replace(/\/+$/, "");
  if (!baseUrl) {
    return { ok: false, models: [], message: `No base URL is known for ${providerLabel(normalized)}.` };
  }
  const modelsUrl = profile?.models_url
    ? profile.models_url
    : /\/v1$/i.test(baseUrl) || /\/(v1|v3|v4)$/i.test(baseUrl)
      ? `${baseUrl}/models`
      : `${baseUrl}/v1/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  const apiKey = options.apiKey ?? null;
  if (apiKey) {
    if ((profile?.api_mode ?? "") === "anthropic_messages") {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const response = await fetchImpl(modelsUrl, { method: "GET", headers, signal: controller.signal });
    if (!response.ok) {
      return { ok: false, models: [], message: `Server answered HTTP ${response.status} at ${modelsUrl}.` };
    }
    const payload: unknown = await response.json().catch(() => null);
    const models = parseLiveModelList(payload);
    if (models.length === 0) {
      return { ok: false, models: [], message: "Server answered, but no model list was found in the reply." };
    }
    return { ok: true, models, message: `Found ${models.length} model(s).` };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return { ok: false, models: [], message: `Could not reach the server: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

/** Parses an OpenAI-style `{ data: [...] }` model list reply. */
export function parseLiveModelList(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  const list = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = [rec.id, rec.name, rec.model].find((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id.trim());
    }
  }
  return ids;
}
