import { describe, it, expect, vi, afterEach } from "vitest";
import {
  customModelsHeaders,
  customModelsUrl,
  fetchCustomModels,
  normalizeCustomStyle,
  parseModelList,
  toCustomModelId,
  type CustomServerConfig
} from "./custom.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("normalizeCustomStyle", () => {
  it("defaults empty input to openai", () => {
    expect(normalizeCustomStyle(undefined)).toBe("openai");
    expect(normalizeCustomStyle("")).toBe("openai");
    expect(normalizeCustomStyle("OPENAI")).toBe("openai");
    expect(normalizeCustomStyle("openai-compatible")).toBe("openai");
  });

  it("accepts anthropic and claude spellings", () => {
    expect(normalizeCustomStyle("anthropic")).toBe("anthropic");
    expect(normalizeCustomStyle(" Claude ")).toBe("anthropic");
  });

  it("rejects unknown styles", () => {
    expect(normalizeCustomStyle("banana")).toBeNull();
  });
});

describe("customModelsUrl", () => {
  it("openai style: bare host gets /v1/models, versioned base gets /models", () => {
    expect(customModelsUrl("http://127.0.0.1:9999", "openai")).toBe("http://127.0.0.1:9999/v1/models");
    expect(customModelsUrl("http://127.0.0.1:9999/v1", "openai")).toBe("http://127.0.0.1:9999/v1/models");
    expect(customModelsUrl("https://api.example.com/openai/v1", "openai")).toBe("https://api.example.com/openai/v1/models");
  });

  it("anthropic style: bare host gets /v1/models, /v1 base gets /models", () => {
    expect(customModelsUrl("http://127.0.0.1:9999", "anthropic")).toBe("http://127.0.0.1:9999/v1/models");
    expect(customModelsUrl("http://127.0.0.1:9999/v1", "anthropic")).toBe("http://127.0.0.1:9999/v1/models");
  });

  it("strips trailing slashes", () => {
    expect(customModelsUrl("http://127.0.0.1:9999/v1/", "openai")).toBe("http://127.0.0.1:9999/v1/models");
  });
});

describe("customModelsHeaders", () => {
  it("openai style sends bearer when a key exists, nothing when it does not", () => {
    const withKey: CustomServerConfig = { baseUrl: "http://x/v1", apiKey: "k1", style: "openai" };
    expect(customModelsHeaders(withKey).Authorization).toBe("Bearer k1");
    const withoutKey: CustomServerConfig = { baseUrl: "http://x/v1", apiKey: null, style: "openai" };
    expect(customModelsHeaders(withoutKey).Authorization).toBeUndefined();
  });

  it("anthropic style sends x-api-key and version", () => {
    const headers = customModelsHeaders({ baseUrl: "http://x", apiKey: "k2", style: "anthropic" });
    expect(headers["x-api-key"]).toBe("k2");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });
});

describe("parseModelList", () => {
  it("parses OpenAI/Anthropic data lists, dedupes, keeps order", () => {
    const payload = { data: [{ id: "a" }, { id: "b" }, { id: "a" }, { name: "c" }, "nope", {}] };
    expect(parseModelList(payload)).toEqual(["a", "b", "c"]);
  });

  it("parses Ollama models lists", () => {
    expect(parseModelList({ models: [{ name: "qwen3.5" }] })).toEqual(["qwen3.5"]);
  });

  it("returns empty for unexpected shapes", () => {
    expect(parseModelList(null)).toEqual([]);
    expect(parseModelList({})).toEqual([]);
    expect(parseModelList("text")).toEqual([]);
  });
});

describe("fetchCustomModels", () => {
  it("fetches and parses the list from an openai-style server", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const result = await fetchCustomModels({
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "key-1",
      style: "openai"
    });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["m1", "m2"]);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9999/v1/models");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer key-1");
  });

  it("reports HTTP errors without throwing", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 404 }));
    const result = await fetchCustomModels({
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: null,
      style: "openai"
    });
    expect(result.ok).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.message).toContain("404");
  });

  it("reports network failure without throwing", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    const result = await fetchCustomModels({
      baseUrl: "http://127.0.0.1:9999",
      apiKey: null,
      style: "anthropic"
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("ECONNREFUSED");
  });

  it("rejects a missing or non-http base URL without fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect((await fetchCustomModels({ baseUrl: "", apiKey: null, style: "openai" })).ok).toBe(false);
    expect((await fetchCustomModels({ baseUrl: "ftp://x", apiKey: null, style: "openai" })).ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("toCustomModelId", () => {
  it("prefixes custom/ once", () => {
    expect(toCustomModelId("my-model")).toBe("custom/my-model");
    expect(toCustomModelId("custom/my-model")).toBe("custom/my-model");
    expect(toCustomModelId("  spaced/model ")).toBe("custom/spaced/model");
  });
});
