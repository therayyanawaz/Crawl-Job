import { afterEach, describe, expect, it, vi } from "vitest";
import { validateApiKey, validateCustomServerKey } from "./validate.js";

function mockStatus(status: number): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("validateApiKey", () => {
  it("rejects an unknown provider without fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await validateApiKey("unknownprovider", "anykey");

    expect(result.state).toBe("rejected");
    expect(result.valid).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports not_required for none-auth providers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await validateApiKey("ollama", "");

    expect(result.state).toBe("not_required");
    expect(result.valid).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("marks HTTP 200 as verified", async () => {
    mockStatus(200);
    const result = await validateApiKey("groq", "sk-test");

    expect(result.state).toBe("verified");
    expect(result.valid).toBe(true);
  });

  it("marks 401 and 403 as rejected", async () => {
    for (const status of [401, 403]) {
      mockStatus(status);
      const result = await validateApiKey("groq", "sk-test");
      expect(result.state).toBe("rejected");
      expect(result.valid).toBe(false);
      vi.restoreAllMocks();
    }
  });

  it("never calls a rate-limited key valid", async () => {
    mockStatus(429);
    const result = await validateApiKey("groq", "sk-test");

    expect(result.state).toBe("rate_limited");
    expect(result.valid).toBe(false);
  });

  it("marks an unexpected status as unverified", async () => {
    mockStatus(500);
    const result = await validateApiKey("openai", "sk-test");

    expect(result.state).toBe("unverified");
    expect(result.valid).toBe(false);
  });

  it("validates a custom server key against its own models address", async () => {
    const fetchSpy = mockStatus(200);
    const result = await validateCustomServerKey({
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "custom-key",
      style: "openai"
    });
    expect(result.state).toBe("verified");
    expect(result.valid).toBe(true);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9999/v1/models");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer custom-key");
  });

  it("skips custom validation when no key is given", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await validateCustomServerKey({
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: null,
      style: "openai"
    });
    expect(result.state).toBe("not_required");
    expect(result.valid).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects a rejected custom key instead of marking it valid", async () => {
    mockStatus(401);
    const result = await validateCustomServerKey({
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "bad-key",
      style: "anthropic"
    });
    expect(result.state).toBe("rejected");
    expect(result.valid).toBe(false);
  });

  it("marks a network failure as unverified instead of valid", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
    const result = await validateApiKey("openai", "sk-test");

    expect(result.state).toBe("unverified");
    expect(result.valid).toBe(false);
  });
});
