import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const keychainState = vi.hoisted(() => ({
  available: true,
  failSet: false,
  failDelete: false,
  store: new Map<string, string>()
}));

vi.mock("keytar", () => {
  const impl = {
    async setPassword(_service: string, account: string, password: string): Promise<void> {
      if (keychainState.failSet) throw new Error("keyring is locked");
      keychainState.store.set(account, password);
    },
    async getPassword(_service: string, account: string): Promise<string | null> {
      return keychainState.store.get(account) ?? null;
    },
    async deletePassword(_service: string, account: string): Promise<boolean> {
      if (keychainState.failDelete) throw new Error("keyring is locked");
      return keychainState.store.delete(account);
    },
    async findCredentials(_service: string): Promise<Array<{ account: string; password: string }>> {
      return [...keychainState.store.entries()].map(([account, password]) => ({ account, password }));
    }
  };
  return { default: keychainState.available ? impl : {} };
});

const tempRoot = mkdtempSync(join(tmpdir(), "model-select-custom-"));
const workRoot = mkdtempSync(join(tmpdir(), "model-select-custom-work-"));
const originalCwd = process.cwd();

let config: typeof import("../utils/config.js");
let keychain: typeof import("../utils/keychain.js");
let showModule: typeof import("./show.js");
let exportModule: typeof import("./export.js");
let validateModule: typeof import("../utils/validate.js");

beforeAll(async () => {
  process.env.APPDATA = tempRoot;
  process.env.XDG_CONFIG_HOME = tempRoot;
  process.env.HOME = tempRoot;
  process.env.USERPROFILE = tempRoot;

  config = await import("../utils/config.js");
  keychain = await import("../utils/keychain.js");
  showModule = await import("./show.js");
  exportModule = await import("./export.js");
  validateModule = await import("../utils/validate.js");
});

beforeEach(() => {
  keychainState.store.clear();
  keychainState.available = true;
  keychainState.failSet = false;
  keychainState.failDelete = false;
  delete process.env.MODEL_SELECT_ALLOW_FILE_STORAGE;
  keychain.__setKeytarLoaderForTests(null);
  process.chdir(workRoot);
  for (const name of [".env.modelselect", ".gitignore"]) {
    const path = join(workRoot, name);
    if (existsSync(path)) rmSync(path);
  }
  writeFileSync(join(workRoot, ".gitignore"), ".env.modelselect\n", "utf-8");
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
});

afterAll(() => {
  process.chdir(originalCwd);
  rmSync(tempRoot, { recursive: true, force: true });
  rmSync(workRoot, { recursive: true, force: true });
});

function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
    }
  };
}

describe("custom provider saved paths", () => {
  it("saves the key with saveProviderApiKey and reads it back for export and models", async () => {
    const result = await config.saveProviderApiKey("custom", "sk-custom-saved-123", "default");
    expect(result.ok).toBe(true);
    expect(await config.getProviderApiKey("custom", "default")).toBe("sk-custom-saved-123");
    expect(keychainState.store.get("default:custom")).toBe("sk-custom-saved-123");
  });

  it("generic validation for custom never uses a fixed vendor address", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await validateModule.validateApiKey("custom", "anything");
    expect(result.state).toBe("unverified");
    expect(result.valid).toBe(false);
    expect(result.message).toContain("no fixed check address");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("show prints a saved custom model, base URL and style", async () => {
    config.saveSelectedConfig("custom", "custom/acme/model-x", "default");
    config.saveCustomServerSettings({ baseUrl: "http://127.0.0.1:9999/v1", apiStyle: "anthropic" }, "default");
    await config.saveProviderApiKey("custom", "sk-show-1234", "default");

    const captured = captureConsole();
    try {
      await showModule.runShowCommand("default");
    } finally {
      captured.restore();
    }
    const output = captured.lines.join("\n");
    expect(output).toContain("custom/acme/model-x");
    expect(output).toContain("http://127.0.0.1:9999/v1");
    expect(output).toContain("anthropic");
    expect(output).toContain("****1234");
    expect(output).not.toContain("unknown provider");
  });

  it("show still works for the catalog placeholder model", async () => {
    config.saveSelectedConfig("custom", "custom/manual", "default");
    config.saveCustomServerSettings({ baseUrl: "http://localhost:1234/v1", apiStyle: "openai" }, "default");

    const captured = captureConsole();
    try {
      await showModule.runShowCommand("default");
    } finally {
      captured.restore();
    }
    const output = captured.lines.join("\n");
    expect(output).toContain("custom/manual");
    expect(output).not.toContain("unknown provider");
  });

  it("export writes MODEL_ID, base URL, style and key for a custom profile", async () => {
    config.saveSelectedConfig("custom", "custom/acme/model-x", "default");
    config.saveCustomServerSettings({ baseUrl: "http://127.0.0.1:9999/v1", apiStyle: "openai" }, "default");
    await config.saveProviderApiKey("custom", "sk-export-9999", "default");

    await exportModule.runExportCommand("default");

    const content = readFileSync(join(workRoot, ".env.modelselect"), "utf-8");
    expect(content).toContain("MODEL_ID=custom/acme/model-x");
    expect(content).toContain("CUSTOM_BASE_URL=http://127.0.0.1:9999/v1");
    expect(content).toContain("CUSTOM_API_STYLE=openai");
    expect(content).toContain("CUSTOM_API_KEY=sk-export-9999");
  });

  it("export works for a custom profile with no key", async () => {
    config.saveSelectedConfig("custom", "custom/local-model", "default");
    config.saveCustomServerSettings({ baseUrl: "http://localhost:1234/v1", apiStyle: "anthropic" }, "default");

    await exportModule.runExportCommand("default");

    const content = readFileSync(join(workRoot, ".env.modelselect"), "utf-8");
    expect(content).toContain("MODEL_ID=custom/local-model");
    expect(content).toContain("CUSTOM_BASE_URL=http://localhost:1234/v1");
    expect(content).toContain("CUSTOM_API_STYLE=anthropic");
    expect(content).not.toContain("CUSTOM_API_KEY=");
  });

  it("export refuses a custom profile with no saved server settings", async () => {
    config.saveSelectedConfig("custom", "custom/manual", "nosettings");

    const captured = captureConsole();
    try {
      await exportModule.runExportCommand("nosettings");
    } finally {
      captured.restore();
    }
    const output = captured.lines.join("\n");
    expect(output).toContain("No custom-server settings saved");
    expect(existsSync(join(workRoot, ".env.modelselect"))).toBe(false);
  });
});
