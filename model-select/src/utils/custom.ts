/** Shared helpers for the generic custom provider. */

export type CustomApiStyle = "openai" | "anthropic";

export interface CustomServerConfig {
  baseUrl: string;
  apiKey: string | null;
  style: CustomApiStyle;
}

export function normalizeCustomStyle(raw: string | undefined): CustomApiStyle | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "openai" || value === "openai-compatible" || value === "openai_compatible") {
    return "openai";
  }
  if (value === "anthropic" || value === "claude") {
    return "anthropic";
  }
  return null;
}

export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export function isVersionedBase(baseUrl: string): boolean {
  return /\/(v1|v3|v4)$/i.test(trimBaseUrl(baseUrl));
}

/** Model list address for a custom server, matching the request-path rules. */
export function customModelsUrl(baseUrl: string, style: CustomApiStyle): string {
  const base = trimBaseUrl(baseUrl);
  if (style === "anthropic") {
    return /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
  }
  return isVersionedBase(base) ? `${base}/models` : `${base}/v1/models`;
}

export function customModelsHeaders(config: CustomServerConfig): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (!config.apiKey) {
    return headers;
  }
  if (config.style === "anthropic") {
    headers["x-api-key"] = config.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  return headers;
}

function readId(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const record = entry as Record<string, unknown>;
  for (const key of ["id", "name", "model", "modelId"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

/**
 * Parses a model list reply. OpenAI-style servers return `{ data: [...] }`;
 * Anthropic-style servers return `{ data: [...] }` too; Ollama returns
 * `{ models: [...] }`. Deduplicates and keeps server order.
 */
export function parseModelList(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const record = payload as Record<string, unknown>;
  const list = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of list) {
    const id = readId(entry);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export interface FetchModelsResult {
  ok: boolean;
  models: string[];
  message: string;
}

/** Fetches the model list from a custom server. Never throws. */
export async function fetchCustomModels(
  config: CustomServerConfig,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000
): Promise<FetchModelsResult> {
  const baseUrl = trimBaseUrl(config.baseUrl ?? "");
  if (!baseUrl) {
    return { ok: false, models: [], message: "No base URL was given." };
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { ok: false, models: [], message: `Base URL "${config.baseUrl}" is not a valid URL.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, models: [], message: `Base URL "${config.baseUrl}" must start with http:// or https://.` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(customModelsUrl(baseUrl, config.style), {
      method: "GET",
      headers: customModelsHeaders(config),
      signal: controller.signal
    });
    if (!response.ok) {
      return {
        ok: false,
        models: [],
        message: `Server answered HTTP ${response.status} at ${customModelsUrl(baseUrl, config.style)}.`
      };
    }
    const payload: unknown = await response.json().catch(() => null);
    const models = parseModelList(payload);
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        message: "Server answered, but no model list was found in the reply."
      };
    }
    return { ok: true, models, message: `Found ${models.length} model(s).` };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return { ok: false, models: [], message: `Could not reach the server: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

/** Builds the exported model ID (`custom/<name>`) from a fetched or typed name. */
export function toCustomModelId(modelName: string): string {
  const name = modelName.trim();
  return name.startsWith("custom/") ? name : `custom/${name}`;
}
