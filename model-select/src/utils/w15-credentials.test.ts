import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const keychainState = vi.hoisted(() => ({
  available: true,
  failSet: false,
  failDelete: false,
  store: new Map<string, string>()
}));

vi.mock("keytar", () => {
  const impl = {
    async setPassword(_service: string, account: string, password: string): Promise<void> {
      if (keychainState.failSet) {
        throw new Error("keyring is locked");
      }
      keychainState.store.set(account, password);
    },
    async getPassword(_service: string, account: string): Promise<string | null> {
      return keychainState.store.get(account) ?? null;
    },
    async deletePassword(_service: string, account: string): Promise<boolean> {
      if (keychainState.failDelete) {
        throw new Error("keyring is locked");
      }
      return keychainState.store.delete(account);
    },
    async findCredentials(_service: string): Promise<Array<{ account: string; password: string }>> {
      return [...keychainState.store.entries()].map(([account, password]) => ({ account, password }));
    }
  };

  return { default: keychainState.available ? impl : {} };
});

const tempRoot = mkdtempSync(join(tmpdir(), "model-select-w15-"));

let config: typeof import("./config.js");
let keychain: typeof import("./keychain.js");

beforeAll(async () => {
  // Keep the real user config untouched: Conf resolves its directory from here.
  process.env.APPDATA = tempRoot;
  process.env.XDG_CONFIG_HOME = tempRoot;
  process.env.HOME = tempRoot;
  process.env.USERPROFILE = tempRoot;

  config = await import("./config.js");
  keychain = await import("./keychain.js");
});

beforeEach(() => {
  keychainState.store.clear();
  keychainState.available = true;
  keychainState.failSet = false;
  keychainState.failDelete = false;
  delete process.env.MODEL_SELECT_ALLOW_FILE_STORAGE;
  keychain.__setKeytarLoaderForTests(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function storedConfigText(): string {
  const path = config.getConfigPath();
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

function storedFileKey(profile: string, providerId: string): string | undefined {
  const parsed = JSON.parse(storedConfigText() || "{}") as {
    profiles?: Record<string, { providers?: Record<string, { apiKey?: string }> }>;
  };
  return parsed.profiles?.[profile]?.providers?.[providerId]?.apiKey;
}

describe("credential storage mode", () => {
  it("uses the OS keychain when it is available and keeps the key out of the config file", async () => {
    const result = await config.saveProviderApiKey("groq", "sk-keychain-only-123", "default");

    expect(result).toEqual({ ok: true, storage: "keychain" });
    expect(keychainState.store.get("default:groq")).toBe("sk-keychain-only-123");
    expect(storedFileKey("default", "groq")).toBeUndefined();
    expect(storedConfigText()).not.toContain("sk-keychain-only-123");
    expect(await config.getProviderApiKey("groq", "default")).toBe("sk-keychain-only-123");
  });

  it("does not silently downgrade to a reversible file key when the keychain is missing", async () => {
    keychain.__setKeytarLoaderForTests(async () => null);

    const result = await config.saveProviderApiKey("groq", "sk-no-keychain-456", "default");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("keychain-unavailable");
      expect(result.message).toContain("MODEL_SELECT_ALLOW_FILE_STORAGE");
    }
    expect(storedFileKey("default", "groq")).toBeUndefined();
    expect(await config.getProviderApiKey("groq", "default")).toBeUndefined();
  });

  it("stores an encrypted file key only when the user has opted in", async () => {
    keychain.__setKeytarLoaderForTests(async () => null);
    vi.stubEnv("MODEL_SELECT_ALLOW_FILE_STORAGE", "1");
    vi.stubEnv("MODEL_SELECT_FILE_PASSPHRASE", "fixture-only-passphrase");

    const result = await config.saveProviderApiKey("groq", "sk-file-fallback-789", "default");

    expect(result).toEqual({ ok: true, storage: "file" });
    const stored = storedFileKey("default", "groq");
    expect(stored).toBeDefined();
    expect(stored).not.toContain("sk-file-fallback-789");
    expect(await config.getProviderApiKey("groq", "default")).toBe("sk-file-fallback-789");
  });
});

describe("profile clearing and deletion", () => {
  it("removes a key that only exists in the keychain", async () => {
    await config.saveProviderApiKey("groq", "sk-in-keychain", "work");

    const result = await config.clearProfileConfig("work");

    expect(result).toEqual({ ok: true, failures: [] });
    expect(keychainState.store.has("work:groq")).toBe(false);
  });

  it("removes keychain accounts that are not listed in the config inventory", async () => {
    // A keychain save from an older version left no inventory entry behind.
    keychainState.store.set("legacy:openai", "sk-orphan");

    const result = await config.clearProfileConfig("legacy");

    expect(result.ok).toBe(true);
    expect(keychainState.store.has("legacy:openai")).toBe(false);
  });

  it("reports a keychain deletion failure instead of claiming the profile was cleared", async () => {
    await config.saveProviderApiKey("groq", "sk-locked", "default");
    keychainState.failDelete = true;

    const deleted = await config.deleteProviderApiKey("groq", "default");
    expect(deleted.ok).toBe(false);
    expect(deleted.removedKeychain).toBe(false);

    const cleared = await config.clearProfileConfig("default");
    expect(cleared.ok).toBe(false);
    expect(cleared.failures.join(" ")).toContain("keyring is locked");
    expect(keychainState.store.has("default:groq")).toBe(true);
  });
});

describe("profile names", () => {
  it("refuses a name that would address a different profile", async () => {
    const result = await config.saveProviderApiKey("groq", "sk-value", "a.b");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("Invalid profile name");
    }
    expect(config.isValidProfileName("a.b")).toBe(false);
    expect(config.isValidProfileName("work")).toBe(true);
  });
});

describe("dotenv export", () => {
  it("quotes values that contain spaces, quotes or comment characters", () => {
    expect(config.encodeDotenvValue("sk-plain123")).toBe("sk-plain123");
    expect(config.encodeDotenvValue("sk with space")).toBe("'sk with space'");
    expect(config.encodeDotenvValue("sk#comment")).toBe("'sk#comment'");
    expect(config.encodeDotenvValue("sk'quote")).toBe('"sk\'quote"');
    expect(() => config.encodeDotenvValue("sk\nline")).toThrow();
  });

  it("writes atomically, keeps unrelated lines and leaves no temp file", () => {
    const directory = mkdtempSync(join(tempRoot, "export-"));
    writeFileSync(join(directory, ".env.modelselect"), "OTHER_SETTING=1\nMODEL_ID=old-model\n", "utf-8");

    const outputPath = config.exportEnvSnippet("llama3.1:8b", "GROQ_API_KEY", "sk a#b", {
      directory
    });
    const content = readFileSync(outputPath, "utf-8");
    const lines = content.split("\n");

    expect(outputPath).toBe(join(directory, ".env.modelselect"));
    expect(lines).toContain("OTHER_SETTING=1");
    expect(lines).toContain("MODEL_ID=llama3.1:8b");
    expect(lines).toContain("GROQ_API_KEY='sk a#b'");
    expect(content).not.toContain("MODEL_ID=old-model");
    expect(readdirSync(directory)).toEqual([".env.modelselect"]);

    if (process.platform !== "win32") {
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses a value that cannot be written as one dotenv line", () => {
    const directory = mkdtempSync(join(tempRoot, "export-bad-"));

    expect(() => config.exportEnvSnippet("model", "GROQ_API_KEY", "sk\nINJECTED=1", { directory })).toThrow();
    expect(existsSync(join(directory, ".env.modelselect"))).toBe(false);
  });
});
