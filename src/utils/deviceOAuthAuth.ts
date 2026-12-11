// Device-code OAuth flows (xAI, MiniMax). Tokens live in one mode-0600
// JSON file kept in step with the runtime copy src/utils/deviceOAuthAuth.ts.
//
// Token files stay out of `.env.modelselect`.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { llmDeviceOauthFile } from "./statePaths.js";

export type OauthProvider = "xai-oauth" | "minimax-oauth";

export interface DeviceOauthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType?: string;
  expiresAt: number; // epoch ms, 0 when unknown
  idToken?: string;
}

const SKEW: Record<OauthProvider, number> = { "xai-oauth": 3_600_000, "minimax-oauth": 60_000 };

export function deviceOauthTokensPath(): string {
  const override = (process.env.CRAWL_JOB_DEVICE_OAUTH_PATH ?? "").trim();
  if (override) return override;
  return llmDeviceOauthFile();
}

/** Test hook: last loaded map, so refresh keeps pairs together. */
let loadedCache: Record<string, Partial<DeviceOauthTokens>> | null = null;

export function readAllDeviceTokens(): Record<string, Partial<DeviceOauthTokens>> {
  const file = deviceOauthTokensPath();
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, Partial<DeviceOauthTokens>>;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function readDeviceTokens(provider: OauthProvider): DeviceOauthTokens | null {
  const raw = readAllDeviceTokens()[provider];
  if (!raw?.accessToken || !raw?.refreshToken) return null;
  return {
    accessToken: raw.accessToken,
    refreshToken: raw.refreshToken,
    tokenType: raw.tokenType,
    expiresAt: Number(raw.expiresAt ?? 0),
    idToken: raw.idToken,
  };
}

export function saveDeviceTokens(provider: OauthProvider, tokens: DeviceOauthTokens): void {
  const all = readAllDeviceTokens();
  all[provider] = tokens;
  const file = deviceOauthTokensPath();
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function clearDeviceTokens(provider: OauthProvider): void {
  const all = readAllDeviceTokens();
  delete all[provider];
  const file = deviceOauthTokensPath();
  if (existsSync(file)) writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
}

/* ---------------------------------- shared ------------------------------- */

type FetchImpl = typeof fetch;
const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface DeviceInstruction {
  url: string;
  userCode: string | null;
}

function formPost(url: string, body: Record<string, string>, fetchImpl: FetchImpl): Promise<Response> {
  return fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });
}

/**
 * Shared Hermes device-instruction screen (auth_device_flow.py
 * `_print_device_code_instructions`).
 */
export function printDeviceInstructions(instr: DeviceInstruction): void {
  console.log();
  console.log("To continue:");
  console.log(`  1. Open: ${instr.url}`);
  if (instr.userCode) console.log(`  2. If prompted, enter code: ${instr.userCode}`);
  tryOpenBrowser(instr.url);
}

function tryOpenBrowser(url: string): void {
  // Best effort only; the printed URL above is the fallback.
  try {
    const cmd = process.platform === "win32" ? "start" : process.platform === "darwin" ? "open" : "xdg-open";
    const args = process.platform === "win32" ? ["", url] : [url];
    const child = spawn(cmd, args, { shell: process.platform === "win32", stdio: "ignore", detached: true });
    child.unref();
    void child;
    console.log("  (Opened browser for verification)");
  } catch {
    console.log("  Could not open browser automatically — use the URL above.");
  }
}

async function jsonBody(res: Response): Promise<Record<string, unknown> | null> {
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return data && typeof data === "object" ? data : null;
}

/**
 * Hermes `_poll_device_token_generic`: poll until success, code errors
 * surface with the plain Hermes copy, pending/slow_down keep waiting.
 */
async function pollToken(args: {
  post: () => Promise<Response>;
  expiresInSec: number;
  intervalMs: number;
  fetchImpl: FetchImpl;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Record<string, unknown>> {
  const sleep = args.sleep ?? sleepDefault;
  const deadline = Date.now() + Math.max(1, args.expiresInSec) * 1000;
  let intervalMs = Math.max(1000, args.intervalMs);
  let edgeBackoff = 0;
  while (Date.now() < deadline) {
    const res = await args.post();
    if (res.ok) {
      const payload = await jsonBody(res);
      if (!payload) throw new Error("Token response was not JSON");
      return payload;
    }
    const payload = await jsonBody(res);
    if (!payload) {
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        edgeBackoff = Math.min(Math.max(edgeBackoff * 2, intervalMs * 2, 5000), 60_000);
        await sleep(Math.min(edgeBackoff, Math.max(0, deadline - Date.now())));
        continue;
      }
      throw new Error(`device sign-in poll failed (HTTP ${res.status})`);
    }
    edgeBackoff = 0;
    const errorCode = String(payload.error ?? "");
    if (errorCode === "authorization_pending" || errorCode === "slow_down") {
      if (errorCode === "slow_down") intervalMs = Math.min(intervalMs + 1000, 30_000);
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
      continue;
    }
    throw new Error(String(payload.error_description ?? errorCode ?? "device sign-in failed"));
  }
  throw new Error("device sign-in timed out (code expired before approval)");
}

function expiryFrom(data: Record<string, unknown>, fallbackKey = "expires_in"): number {
  const v = Number(data[fallbackKey] ?? 0);
  return Number.isFinite(v) && v > 0 ? Date.now() + v * 1000 : 0;
}

/* ----------------------------------- xAI --------------------------------- */

export const XAI_ISSUER = "https://auth.x.ai";
export const XAI_DISCOVERY_URL = `${XAI_ISSUER}/.well-known/openid-configuration`;
export const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
export const XAI_OAUTH_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
export const XAI_GROK_PROXY_HEADERS: Record<string, string> = {
  "X-XAI-Token-Auth": "xai-grok-cli",
  "x-authenticateresponse": "authenticate-response",
  "x-grok-client-mode": "headless",
  "x-grok-client-version": "1.0.67",
  "x-grok-client-identifier": "grok-shell",
};

async function xaiDiscovery(fetchImpl: FetchImpl): Promise<{ tokenEndpoint: string }> {
  const res = await fetchImpl(XAI_DISCOVERY_URL, { headers: { Accept: "application/json" } });
  const data = await jsonBody(res);
  if (!res.ok || !data?.token_endpoint) throw new Error(`xAI OIDC discovery failed (HTTP ${res.status})`);
  return { tokenEndpoint: String(data.token_endpoint) };
}

export async function loginXaiDevice(options: { fetchImpl?: FetchImpl; sleep?: (ms: number) => Promise<void> } = {}): Promise<DeviceOauthTokens> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await formPost(`${XAI_ISSUER}/oauth2/device/code`, { client_id: XAI_CLIENT_ID, scope: XAI_SCOPE }, fetchImpl);
  const data = await jsonBody(res);
  if (!res.ok || !data?.device_code || !data?.user_code) {
    throw new Error(`xAI device-code request failed (HTTP ${res.status})`);
  }
  const url = String(data.verification_uri ?? data.verification_url ?? `${XAI_ISSUER}/oauth2/device`);
  const userCode = String(data.user_code);
  const intervalSec = Math.max(1, Number(data.interval ?? 5));
  const expiresIn = Math.max(60, Number(data.expires_in ?? 600));
  console.log();
  console.log("Signing in to xAI Grok OAuth (SuperGrok / Premium+)...");
  console.log("(Crawl-Job creates its own local OAuth session)");
  printDeviceInstructions({ url, userCode });
  console.log(`Waiting for approval (polling every ${intervalSec}s)...`);

  const payload = await pollToken({
    post: () => formPost(`${XAI_ISSUER}/oauth2/token`, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: XAI_CLIENT_ID,
      device_code: String(data.device_code),
    }, fetchImpl),
    expiresInSec: expiresIn,
    intervalMs: intervalSec * 1000,
    fetchImpl,
    sleep: options.sleep,
  });
  if (!payload.access_token) throw new Error("Token response did not include access_token");
  const tokens: DeviceOauthTokens = {
    accessToken: String(payload.access_token),
    refreshToken: String(payload.refresh_token ?? ""),
    tokenType: String(payload.token_type ?? "Bearer"),
    expiresAt: expiryFrom(payload),
    idToken: payload.id_token ? String(payload.id_token) : undefined,
  };
  saveDeviceTokens("xai-oauth", tokens);
  return tokens;
}

/* --------------------------------- MiniMax ------------------------------- */

export const MINIMAX_CLIENT_ID = "78257093-7e40-4613-99e0-527b14b39113";
export const MINIMAX_SCOPE = "group_id profile model.completion";
export const MINIMAX_GLOBAL_PORTAL = "https://api.minimax.io";
export const MINIMAX_GLOBAL_INFERENCE = "https://api.minimax.io/anthropic";
export const MINIMAX_CN_PORTAL = "https://api.minimaxi.com";
export const MINIMAX_CN_INFERENCE = "https://api.minimaxi.com/anthropic";

export function minimaxPkce(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(48).toString("base64url").slice(0, 96);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  return { verifier, challenge, state };
}

export interface MinimaxLoginOptions { region?: "global" | "cn"; fetchImpl?: FetchImpl; sleep?: (ms: number) => Promise<void> }

export async function loginMinimaxDevice(options: MinimaxLoginOptions = {}): Promise<DeviceOauthTokens> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const region = options.region ?? "global";
  const portal = region === "cn" ? MINIMAX_CN_PORTAL : MINIMAX_GLOBAL_PORTAL;
  const { verifier, challenge, state } = minimaxPkce();

  console.log(`Starting login via MiniMax (${region}) OAuth...`);
  console.log(`Portal: ${portal}`);

  const res = await formPost(`${portal}/oauth/code`, {
    response_type: "code",
    client_id: MINIMAX_CLIENT_ID,
    scope: MINIMAX_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }, fetchImpl);
  const data = await jsonBody(res);
  if (!res.ok || !data?.user_code) throw new Error(`MiniMax device-code request failed (HTTP ${res.status})`);
  // The server sends the real page (platform.minimax.io/oauth-authorize?...);
  // the bare /oauth path on the API host is a 404, so never fall back to it.
  const fallbackPage = region === "cn" ? "https://platform.minimaxi.com/oauth-authorize" : "https://platform.minimax.io/oauth-authorize";
  const userCode = String(data.user_code);
  const url = String(data.verification_uri ?? `${fallbackPage}?user_code=${encodeURIComponent(userCode)}`);
  const expiresIn = Math.max(60, Number(data.expired_in ?? data.expires_in ?? 600));
  // Hermes reads `interval` as milliseconds here.
  const intervalMsRaw = data.interval !== undefined && data.interval !== null ? Number(data.interval) : null;
  const intervalMs = intervalMsRaw && intervalMsRaw > 0 ? intervalMsRaw : 2000;

  printDeviceInstructions({ url, userCode });
  console.log("Waiting for approval...");

  let tokenData: Record<string, unknown> | null = null;
  const deadline = Date.now() + expiresIn * 1000;
  const sleep = options.sleep ?? sleepDefault;
  while (Date.now() < deadline) {
    const poll = await formPost(`${portal}/oauth/token`, {
      grant_type: "urn:ietf:params:oauth:grant-type:user_code",
      client_id: MINIMAX_CLIENT_ID,
      user_code: userCode,
      code_verifier: verifier,
    }, fetchImpl);
    const payload = await jsonBody(poll);
    if (poll.ok && payload && (payload.status === "success" || payload.status === undefined) && payload.access_token) {
      tokenData = payload;
      break;
    }
    const status = String(payload?.status ?? "");
    if (status === "pending" || poll.status === 428 || poll.status === 400) {
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
      continue;
    }
    if (status === "error" || payload?.error) {
      const p = payload as Record<string, unknown>;
      throw new Error(String(p.error_description ?? p.error ?? "MiniMax sign-in failed"));
    }
    if (!poll.ok) throw new Error(`MiniMax token poll failed (HTTP ${poll.status})`);
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
  if (!tokenData?.access_token) throw new Error("MiniMax sign-in timed out (code expired before approval)");
  const tokens: DeviceOauthTokens = {
    accessToken: String(tokenData.access_token),
    refreshToken: String(tokenData.refresh_token ?? ""),
    tokenType: String(tokenData.token_type ?? "Bearer"),
    expiresAt: expiryFrom(tokenData, "expired_in") || expiryFrom(tokenData),
  };
  saveDeviceTokens("minimax-oauth", tokens);
  console.log("✓ MiniMax OAuth login successful.");
  if (tokenData.notification_message) console.log(`Note from MiniMax: ${String(tokenData.notification_message)}`);
  return tokens;
}

/* --------------------------------- refresh ------------------------------- */

export async function refreshDeviceTokens(
  provider: OauthProvider,
  tokens: DeviceOauthTokens,
  fetchImpl: FetchImpl = fetch,
  opts: { minimaxRegion?: "global" | "cn" } = {},
): Promise<DeviceOauthTokens> {
  if (!tokens.refreshToken) throw new Error(`${provider} OAuth is missing refresh_token. Re-authenticate with sign-in.`);
  let url: string;
  let body: Record<string, string>;
  if (provider === "xai-oauth") {
    const { tokenEndpoint } = await xaiDiscovery(fetchImpl);
    url = tokenEndpoint;
    body = { grant_type: "refresh_token", client_id: XAI_CLIENT_ID, refresh_token: tokens.refreshToken };
  } else {
    const portal = opts.minimaxRegion === "cn" ? MINIMAX_CN_PORTAL : MINIMAX_GLOBAL_PORTAL;
    url = `${portal}/oauth/token`;
    body = { grant_type: "refresh_token", client_id: MINIMAX_CLIENT_ID, refresh_token: tokens.refreshToken };
  }
  const res = await formPost(url, body, fetchImpl);
  const data = await jsonBody(res);
  if (!res.ok || !data?.access_token) throw new Error(`${provider} token refresh failed (HTTP ${res.status})`);
  const next: DeviceOauthTokens = {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token ?? tokens.refreshToken),
    tokenType: String(data.token_type ?? tokens.tokenType ?? "Bearer"),
    expiresAt: expiryFrom(data, "expired_in") || expiryFrom(data),
    idToken: data.id_token ? String(data.id_token) : tokens.idToken,
  };
  saveDeviceTokens(provider, next);
  return next;
}

export async function getValidDeviceToken(
  provider: OauthProvider,
  fetchImpl: FetchImpl = fetch,
  opts: { minimaxRegion?: "global" | "cn" } = {},
): Promise<DeviceOauthTokens | null> {
  const tokens = readDeviceTokens(provider);
  if (!tokens) return null;
  if (tokens.expiresAt && tokens.expiresAt - SKEW[provider] > Date.now()) return tokens;
  if (!tokens.expiresAt) return tokens;
  try {
    return await refreshDeviceTokens(provider, tokens, fetchImpl, opts);
  } catch {
    return tokens.expiresAt > Date.now() ? tokens : null;
  }
}
