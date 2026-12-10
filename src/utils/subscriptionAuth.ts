/**
 * ChatGPT-subscription sign-in for OpenAI Codex models — no API key, no API
 * billing. The user proves their subscription with a short device code
 * (the same flow the Codex CLI uses); we exchange it for OAuth tokens,
 * refresh them before they expire, and keep them in one mode-0600 file
 * under the state root. Tokens are never written to .env files.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { llmSubscriptionFile } from './statePaths.js';

export const OPENAI_ISSUER = 'https://auth.openai.com';
export const OPENAI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const DEVICE_VERIFICATION_URL = 'https://auth.openai.com/codex/device';
export const CODEX_BACKEND_URL = 'https://chatgpt.com/backend-api/codex';
/** Refresh this long before expiry so a long request never dies mid-flight. */
export const REFRESH_SKEW_MS = 5 * 60_000;

export interface SubscriptionTokens {
    accessToken: string;
    refreshToken: string;
    accountId: string | null;
    /** Epoch ms at which the access token stops being accepted. */
    expiresAt: number;
}

type FetchImpl = typeof fetch;

function decodeJwtPayload(token: string): Record<string, unknown> | null {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    try {
        const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        const parsed: unknown = JSON.parse(json);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

/** ChatGPT account id lives in the `https://api.openai.com/auth` JWT claim. */
export function accountIdFromToken(token: string): string | null {
    const payload = decodeJwtPayload(token);
    if (!payload) return null;
    const auth = payload['https://api.openai.com/auth'];
    if (auth && typeof auth === 'object') {
        const id = (auth as Record<string, unknown>).chatgpt_account_id;
        if (typeof id === 'string' && id) return id;
    }
    if (typeof payload.chatgpt_account_id === 'string' && payload.chatgpt_account_id) {
        return payload.chatgpt_account_id;
    }
    const orgs = payload.organizations;
    if (Array.isArray(orgs) && orgs[0] && typeof orgs[0] === 'object') {
        const id = (orgs[0] as Record<string, unknown>).id;
        if (typeof id === 'string' && id) return id;
    }
    return null;
}

export function tokensPath(): string {
    return llmSubscriptionFile();
}

export function readSubscriptionTokens(file = tokensPath()): SubscriptionTokens | null {
    if (!existsSync(file)) return null;
    try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<SubscriptionTokens>;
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

export function saveSubscriptionTokens(tokens: SubscriptionTokens, file = tokensPath()): void {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch { /* Windows ACLs apply instead. */ }
}

export function clearSubscriptionTokens(file = tokensPath()): void {
    if (existsSync(file)) writeFileSync(file, '', { mode: 0o600 });
}

interface TokenResponse {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
}

function toTokens(data: TokenResponse, previousRefresh?: string): SubscriptionTokens {
    if (!data.access_token) throw new Error('token endpoint returned no access_token');
    const expiresInSec = Number(data.expires_in ?? 3600);
    const accessToken = data.access_token;
    return {
        accessToken,
        refreshToken: data.refresh_token ?? previousRefresh ?? '',
        accountId: accountIdFromToken(accessToken) ?? (data.id_token ? accountIdFromToken(data.id_token) : null),
        expiresAt: Date.now() + Math.max(0, expiresInSec) * 1000,
    };
}

async function postForm(url: string, fields: Record<string, string>, fetchImpl: FetchImpl): Promise<TokenResponse> {
    const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
    });
    const data = (await res.json().catch(() => null)) as TokenResponse | null;
    if (!res.ok || !data) {
        throw new Error(`token endpoint ${url} answered HTTP ${res.status}`);
    }
    return data;
}

export async function refreshSubscriptionTokens(
    tokens: SubscriptionTokens,
    fetchImpl: FetchImpl = fetch,
): Promise<SubscriptionTokens> {
    const data = await postForm(`${OPENAI_ISSUER}/oauth/token`, {
        grant_type: 'refresh_token',
        refresh_token: tokens.refreshToken,
        client_id: OPENAI_CLIENT_ID,
    }, fetchImpl);
    const next = toTokens(data, tokens.refreshToken);
    if (!next.accountId) next.accountId = tokens.accountId;
    saveSubscriptionTokens(next);
    return next;
}

/** Returns stored tokens, refreshing first when expiry is within the skew window. */
export async function ensureFreshSubscriptionTokens(
    fetchImpl: FetchImpl = fetch,
    now: number = Date.now(),
): Promise<SubscriptionTokens | null> {
    const tokens = readSubscriptionTokens();
    if (!tokens) return null;
    if (tokens.expiresAt - now > REFRESH_SKEW_MS && tokens.expiresAt > 0) return tokens;
    if (!tokens.refreshToken) return tokens.expiresAt > now ? tokens : null;
    try {
        return await refreshSubscriptionTokens(tokens, fetchImpl);
    } catch {
        return tokens.expiresAt > now ? tokens : null;
    }
}

export interface DeviceCode {
    deviceAuthId: string;
    userCode: string;
    url: string;
    intervalMs: number;
}

export async function requestDeviceCode(fetchImpl: FetchImpl = fetch): Promise<DeviceCode> {
    const res = await fetchImpl(`${OPENAI_ISSUER}/api/accounts/deviceauth/usercode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: OPENAI_CLIENT_ID }),
    });
    const data = (await res.json().catch(() => null)) as {
        device_auth_id?: string; user_code?: string; interval?: number | string;
    } | null;
    if (!res.ok || !data?.device_auth_id || !data?.user_code) {
        throw new Error(`device-code request failed (HTTP ${res.status})`);
    }
    const intervalSec = Number.parseInt(String(data.interval ?? '5'), 10);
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
    /** Called once with the code the user must enter in their browser. */
    onUserCode?: (code: DeviceCode) => void;
    timeoutMs?: number;
    /** Test/CI hook: a fixed code request instead of a live one. */
    deviceCode?: DeviceCode;
}

/**
 * Full device-code sign-in: show the user a code, poll until they approve
 * it in the browser, exchange the authorization code, store the tokens.
 */
export async function loginWithDeviceCode(options: DeviceLoginOptions = {}): Promise<SubscriptionTokens> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const sleep = options.sleep ?? sleepDefault;
    const code = options.deviceCode ?? (await requestDeviceCode(fetchImpl));
    options.onUserCode?.(code);

    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
    let intervalMs = code.intervalMs;
    let authorization: { authorization_code?: string; code_verifier?: string } | null = null;

    while (Date.now() < deadline) {
        await sleep(intervalMs);
        const res = await fetchImpl(`${OPENAI_ISSUER}/api/accounts/deviceauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ device_auth_id: code.deviceAuthId, user_code: code.userCode }),
        });
        const data = (await res.json().catch(() => null)) as
            ({ authorization_code?: string; code_verifier?: string; error?: string } | null);
        if (res.ok && data?.authorization_code) {
            authorization = data;
            break;
        }
        const errText = typeof data?.error === 'string' ? data.error : '';
        const pending = res.status === 403 || res.status === 404
            || errText.includes('authorization_pending') || errText.includes('slow_down');
        if (!pending) throw new Error(`device-code polling failed (HTTP ${res.status})`);
        if (errText.includes('slow_down')) intervalMs += 5000;
    }
    if (!authorization?.authorization_code || !authorization.code_verifier) {
        throw new Error('device-code sign-in timed out or was not approved');
    }

    const data = await postForm(`${OPENAI_ISSUER}/oauth/token`, {
        grant_type: 'authorization_code',
        client_id: OPENAI_CLIENT_ID,
        code: authorization.authorization_code,
        code_verifier: authorization.code_verifier,
        redirect_uri: `${OPENAI_ISSUER}/deviceauth/callback`,
    }, fetchImpl);
    const tokens = toTokens(data);
    saveSubscriptionTokens(tokens);
    return tokens;
}
