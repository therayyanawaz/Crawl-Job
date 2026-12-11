import { getProviderById } from "../data/providers.js";
import { getProviderRoute } from "../data/providerRoutes.js";
import { readSubscriptionTokens } from "./subscription.js";
import { customModelsHeaders, customModelsUrl, type CustomServerConfig } from "./custom.js";

export type ValidationState =
  | "verified"
  | "rejected"
  | "rate_limited"
  | "unverified"
  | "not_required";

export interface ApiKeyValidationResult {
  state: ValidationState;
  /** Kept for callers that only need "safe to keep using". Never means verified. */
  valid: boolean;
  message: string;
}

interface ValidationRequestConfig {
  url: (apiKey: string) => string;
  init: (apiKey: string) => RequestInit;
}

const VALIDATION_CONFIG: Record<string, ValidationRequestConfig> = {
  anthropic: {
    url: () => "https://api.anthropic.com/v1/models",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2026-10-21"
      }
    })
  },
  openai: {
    url: () => "https://api.openai.com/v1/models",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })
  },
  google: {
    url: () => "https://generativelanguage.googleapis.com/v1beta/models",
    init: (apiKey: string) => ({ method: "GET", headers: { "x-goog-api-key": apiKey } })
  },
  mistral: {
    url: () => "https://api.mistral.ai/openai/v1/models",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })
  },
  groq: {
    url: () => "https://api.groq.com/openai/v1/models",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })
  },
  xai: {
    url: () => "https://api.x.ai/v1/models",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })
  },
  openrouter: {
    url: () => "https://openrouter.ai/api/v1/models",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })
  },
  huggingface: {
    url: () => "https://huggingface.co/api/whoami",
    init: (apiKey: string) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })
  }
};

/**
 * Validates a key against a custom server: asks the server's own model list
 * address with the server's own auth. A 200 means the key was accepted.
 */
export async function validateCustomServerKey(
  server: CustomServerConfig,
  fetchImpl: typeof fetch = fetch
): Promise<ApiKeyValidationResult> {
  const baseUrl = server.baseUrl.trim();
  if (!baseUrl) {
    return { state: "rejected", valid: false, message: "✘ No base URL was given for the custom server" };
  }
  if (!server.apiKey) {
    return { state: "not_required", valid: true, message: "No key given for the custom server; nothing to verify" };
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 5000);
  try {
    const response = await fetchImpl(customModelsUrl(baseUrl, server.style), {
      method: "GET",
      headers: customModelsHeaders(server),
      signal: abortController.signal
    });
    return getStatusResult(response.status);
  } catch {
    return {
      state: "unverified",
      valid: false,
      message: "⚠ Could not reach the custom server; the key is stored as unverified, not as valid"
    };
  } finally {
    clearTimeout(timeout);
  }
}

function getStatusResult(status: number): ApiKeyValidationResult {
  if (status === 200 || status === 201) {
    return { state: "verified", valid: true, message: "✔ Key verified successfully" };
  }

  if (status === 401 || status === 403) {
    return {
      state: "rejected",
      valid: false,
      message: "✘ Invalid key — authentication rejected by provider"
    };
  }

  if (status === 429) {
    return {
      state: "rate_limited",
      valid: false,
      message: "⚠ Rate limited — the key could not be verified, and it is not marked valid"
    };
  }

  return {
    state: "unverified",
    valid: false,
    message: `⚠ Provider answered HTTP ${status}; the key is stored as unverified`
  };
}

export async function validateApiKey(providerId: string, apiKey: string): Promise<ApiKeyValidationResult> {
  const provider = getProviderById(providerId);

  if (!provider) {
    return {
      state: "rejected",
      valid: false,
      message: `✘ Unknown provider "${providerId}" — nothing was saved`
    };
  }

  if (provider.authType === "oauth") {
    const tokens = readSubscriptionTokens();
    if (tokens) {
      return {
        state: "verified",
        valid: true,
        message: "✔ ChatGPT subscription sign-in present (tokens refresh automatically)"
      };
    }
    return {
      state: "rejected",
      valid: false,
      message: "✘ No subscription sign-in found — run `model-select login` and enter the device code"
    };
  }

  if (provider.authType === "none") {
    return {
      state: "not_required",
      valid: true,
      message: "No key required for this provider (local server)"
    };
  }

  if (provider.id === "custom") {
    // The generic path below uses fixed vendor addresses. A custom server
    // must be asked at its own address, so it never goes there.
    return {
      state: "unverified",
      valid: false,
      message:
        "⚠ The custom provider has no fixed check address. Verify the key in the custom setup flow against your server."
    };
  }

  const config = VALIDATION_CONFIG[providerId] ?? VALIDATION_CONFIG[provider.hermesSlug];
  if (!config) {
    // Generic Hermes route: the provider's own /models address with its
    // own auth (same probe as the live picker). Catalog-only slugs have
    // no base URL and stay unverified.
    const route = getProviderRoute(provider.hermesSlug);
    if (!route.baseUrl) {
      return {
        state: "unverified",
        valid: false,
        message: "⚠ This provider is catalog-only in this project (no HTTP route); the key stays unverified"
      };
    }
    const modelsUrl = route.apiFormat === "anthropic" ? `${route.baseUrl}/v1/models` : `${route.baseUrl}/models`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (route.authHeader === "x-api-key") {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else if (route.authHeader === "Authorization") {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    try {
      const response = await fetch(modelsUrl, { method: "GET", headers, signal: AbortSignal.timeout(5000) });
      return getStatusResult(response.status);
    } catch {
      return {
        state: "unverified",
        valid: false,
        message: "⚠ Could not reach the provider; the key is stored as unverified, not as valid"
      };
    }
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => {
    abortController.abort();
  }, 5000);

  try {
    const requestInit = config.init(apiKey);
    const response = await fetch(config.url(apiKey), {
      ...requestInit,
      signal: abortController.signal
    });

    return getStatusResult(response.status);
  } catch {
    return {
      state: "unverified",
      valid: false,
      message: "⚠ Could not reach the provider; the key is stored as unverified, not as valid"
    };
  } finally {
    clearTimeout(timeout);
  }
}
