import { createCipheriv, scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { decryptValue, encryptValue } from "./config.js";

beforeEach(() => vi.stubEnv("MODEL_SELECT_FILE_PASSPHRASE", "fixture-only-passphrase"));
afterEach(() => vi.unstubAllEnvs());

describe("encrypt/decrypt", () => {
  it("roundtrip preserves original value", () => {
    const original = "sk-test-api-key-12345678";
    expect(decryptValue(encryptValue(original))).toBe(original);
  });

  it("encrypted value is not plaintext", () => {
    const original = "super-secret-key";
    expect(encryptValue(original)).not.toContain(original);
  });

  it("two encryptions of same value produce different ciphertexts (random IV)", () => {
    const value = "same-key";
    expect(encryptValue(value)).not.toBe(encryptValue(value));
  });

  it("encrypted output contains IV separator colon", () => {
    expect(encryptValue("test")).toContain(":");
  });
});

describe("W15 sealed key storage", () => {
  it("seals with a per-value salt instead of a public constant", () => {
    const a = encryptValue("sk-same-value");
    const b = encryptValue("sk-same-value");
    const saltA = a.split(":")[1];
    const saltB = b.split(":")[1];
    expect(a.startsWith("v3:")).toBe(true);
    expect(saltA).not.toBe(saltB);
    expect(a.split(":")).toHaveLength(5);
  });

  it("rejects a tampered ciphertext instead of returning a corrupted key", () => {
    const parts = encryptValue("sk-original").split(":");
    const body = parts[4];
    parts[4] = (body[0] === "a" ? "b" : "a") + body.slice(1);
    expect(decryptValue(parts.join(":"))).toBe("");
  });

  it("still reads keys written with the legacy static salt", () => {
    const machineKey = process.env.USER ?? process.env.USERNAME ?? "default-user";
    const legacyKey = scryptSync(machineKey, "model-select-static-salt-v1", 32);
    const iv = Buffer.alloc(16, 7);
    const cipher = createCipheriv("aes-256-cbc", legacyKey, iv);
    const sealed = `${iv.toString("hex")}:${cipher.update("sk-legacy", "utf8", "hex")}${cipher.final("hex")}`;
    expect(decryptValue(sealed)).toBe("sk-legacy");
  });
});
