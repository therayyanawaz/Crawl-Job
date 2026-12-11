// Qwen CLI credential file (`~/.qwen/oauth_creds.json`), read-only here.
// Current Qwen CLI no longer creates this file (discontinued 2026-04-15),
// so a missing file carries the exact Hermes discontinued message.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const QWEN_OAUTH_DISCONTINUED =
  "Qwen OAuth was discontinued on 2026-04-15 and current Qwen CLI no longer creates ~/.qwen/oauth_creds.json. Pick an API-key provider instead: Alibaba Cloud (Token Plan), Alibaba Cloud (Coding Plan) or Qwen Cloud.";

export function qwenCliTokensPath(): string {
  const override = (process.env.QWEN_OAUTH_CREDS_PATH ?? "").trim();
  if (override) return override;
  return join(homedir(), ".qwen", "oauth_creds.json");
}

export type QwenReadResult =
  | { ok: true; path: string; accessToken: string; refreshToken: string; expiresAt: number }
  | { ok: false; path: string; message: string };

export function readQwenCliTokens(): QwenReadResult {
  const path = qwenCliTokensPath();
  if (!existsSync(path)) {
    return { ok: false, path, message: "Qwen CLI credentials not found." };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const accessToken = String(raw.access_token ?? "").trim();
    if (!accessToken) return { ok: false, path, message: "Qwen CLI credentials file has no access token." };
    return {
      ok: true,
      path,
      accessToken,
      refreshToken: String(raw.refresh_token ?? "").trim(),
      expiresAt: Number(raw.expiry_date ?? raw.expires_at ?? 0),
    };
  } catch {
    return { ok: false, path, message: "Qwen CLI credentials file could not be read." };
  }
}
