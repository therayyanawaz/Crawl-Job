import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Mirrors of the crawl-job subscription module; keep the wire shape in sync. */
export const OPENAI_ISSUER = "https://auth.openai.com";
export const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const DEVICE_VERIFICATION_URL = "https://auth.openai.com/codex/device";

export interface SubscriptionTokens {
  accessToken: string;
  refreshToken: string;
  accountId: string | null;
  expiresAt: number;
}

export function subscriptionTokensPath(): string {
  const override = (process.env.CRAWL_JOB_SUBSCRIPTION_PATH ?? "").trim();
  if (override) return override;
  return join(process.cwd(), "storage", "llm-subscription.json");
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function accountIdFromToken(token: string): string | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const auth = payload["https://api.openai.com/auth"];
  if (auth && typeof auth === "object") {
    const id = (auth as Record<string, unknown>).chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  }
  if (typeof payload.chatgpt_account_id === "string" && payload.chatgpt_account_id) {
    return payload.chatgpt_account_id;
  }
  return null;
}

export function readSubscriptionTokens(): SubscriptionTokens | null {
  const file = subscriptionTokensPath();
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SubscriptionTokens>;
    if (!raw.accessToken || !raw.refreshToken) return null;
    return {
      accessToken: raw.accessToken,
      refreshToken: raw.refreshToken,
      accountId: raw.accountId ?? accountIdFromToken(raw.accessToken),
      expiresAt: Number(raw.expiresAt ?? 0),
    };
  } catch {
    return null;
  }
}

export function saveSubscriptionTokens(tokens: SubscriptionTokens): void {
  const file = subscriptionTokensPath();
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function clearSubscriptionTokens(): void {
  const file = subscriptionTokensPath();
  if (existsSync(file)) writeFileSync(file, "", { mode: 0o600 });
}

export interface DeviceCode {
  deviceAuthId: string;
  userCode: string;
  url: string;
  intervalMs: number;
}

type FetchImpl = typeof fetch;

export async function requestDeviceCode(fetchImpl: FetchImpl = fetch): Promise<DeviceCode> {
  const res = await fetchImpl(`${OPENAI_ISSUER}/api/accounts/deviceauth/usercode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: OPENAI_CLIENT_ID }),
  });
  const data = (await res.json().catch(() => null)) as {
    device_auth_id?: string;
    user_code?: string;
    interval?: number | string;
  } | null;
  if (!res.ok || !data?.device_auth_id || !data?.user_code) {
    throw new Error(`device-code request failed (HTTP ${res.status})`);
  }
  const intervalSec = Number.parseInt(String(data.interval ?? "5"), 10);
  return {
    deviceAuthId: data.device_auth_id,
    userCode: data.user_code,
    url: DEVICE_VERIFICATION_URL,
    intervalMs: (Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec : 5) * 1000,
  };
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface DeviceLoginOptions {
  fetchImpl?: FetchImpl;
  sleep?: (ms: number) => Promise<void>;
  onUserCode?: (code: DeviceCode) => void;
  timeoutMs?: number;
}

export async function loginWithDeviceCode(options: DeviceLoginOptions = {}): Promise<SubscriptionTokens> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? sleepDefault;
  const code = await requestDeviceCode(fetchImpl);
  options.onUserCode?.(code);

  const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
  let intervalMs = code.intervalMs;
  let authorization: { authorization_code?: string; code_verifier?: string } | null = null;

  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const res = await fetchImpl(`${OPENAI_ISSUER}/api/accounts/deviceauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_auth_id: code.deviceAuthId, user_code: code.userCode }),
    });
    const data = (await res.json().catch(() => null)) as
      ({ authorization_code?: string; code_verifier?: string; error?: string } | null);
    if (res.ok && data?.authorization_code) {
      authorization = data;
      break;
    }
    const errText = typeof data?.error === "string" ? data.error : "";
    const pending = res.status === 403 || res.status === 404
      || errText.includes("authorization_pending") || errText.includes("slow_down");
    if (!pending) throw new Error(`device-code polling failed (HTTP ${res.status})`);
    if (errText.includes("slow_down")) intervalMs += 5000;
  }
  if (!authorization?.authorization_code || !authorization.code_verifier) {
    throw new Error("device-code sign-in timed out or was not approved");
  }

  const res = await fetchImpl(`${OPENAI_ISSUER}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: OPENAI_CLIENT_ID,
      code: authorization.authorization_code,
      code_verifier: authorization.code_verifier,
      redirect_uri: `${OPENAI_ISSUER}/deviceauth/callback`,
    }).toString(),
  });
  const data = (await res.json().catch(() => null)) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  } | null;
  if (!res.ok || !data?.access_token) {
    throw new Error(`token exchange failed (HTTP ${res.status})`);
  }
  const tokens: SubscriptionTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? "",
    accountId: accountIdFromToken(data.access_token)
      ?? (data.id_token ? accountIdFromToken(data.id_token) : null),
    expiresAt: Date.now() + Math.max(0, Number(data.expires_in ?? 3600)) * 1000,
  };
  saveSubscriptionTokens(tokens);
  return tokens;
}
