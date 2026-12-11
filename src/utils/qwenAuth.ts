// Qwen CLI credential file (`~/.qwen/oauth_creds.json`) — runtime copy of
// model-select/src/utils/qwen.ts, plus refresh (Hermes auth_qwen.py).
// The file is owned by the Qwen CLI; refresh rewrites it atomically.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const QWEN_OAUTH_DISCONTINUED =
    'Qwen OAuth was discontinued on 2026-04-15 and current Qwen CLI no longer creates ~/.qwen/oauth_creds.json. Pick an API-key provider instead: Alibaba Cloud (Token Plan), Alibaba Cloud (Coding Plan) or Qwen Cloud.';
export const QWEN_OAUTH_CLIENT_ID = 'f0304373b74a44d2b584a3fb70ca9e56';
export const QWEN_OAUTH_TOKEN_URL = 'https://chat.qwen.ai/api/v1/oauth2/token';
export const QWEN_BASE_URL = 'https://portal.qwen.ai/v1';
const REFRESH_SKEW_MS = 120_000;

export function qwenCliTokensPath(): string {
    const override = (process.env.QWEN_OAUTH_CREDS_PATH ?? '').trim();
    if (override) return override;
    return path.join(homedir(), '.qwen', 'oauth_creds.json');
}

export interface QwenCliTokens {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
}

export function readQwenCliTokens(): QwenCliTokens | null {
    const file = qwenCliTokensPath();
    if (!existsSync(file)) return null;
    try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        const accessToken = String(raw.access_token ?? '').trim();
        if (!accessToken) return null;
        return {
            accessToken,
            refreshToken: String(raw.refresh_token ?? '').trim(),
            expiresAt: Number(raw.expiry_date ?? raw.expires_at ?? 0),
        };
    } catch {
        return null;
    }
}

function saveQwenCliTokens(tokens: { access_token: string; refresh_token: string; token_type: string; resource_url: string; expiry_date: number }): void {
    const file = qwenCliTokensPath();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
}

type FetchImpl = typeof fetch;

export async function refreshQwenCliTokens(
    tokens: QwenCliTokens,
    fetchImpl: FetchImpl = fetch,
): Promise<QwenCliTokens> {
    if (!tokens.refreshToken) {
        throw new Error(`Qwen OAuth refresh token missing. ${QWEN_OAUTH_DISCONTINUED}`);
    }
    const res = await fetchImpl(QWEN_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tokens.refreshToken,
            client_id: QWEN_OAUTH_CLIENT_ID,
        }).toString(),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !data?.access_token) {
        const temporary = res.status >= 500 || res.status === 408 || res.status === 429;
        throw new Error(temporary
            ? `Qwen OAuth refresh is temporarily unavailable (HTTP ${res.status}). Retry later.`
            : `Qwen OAuth refresh failed. ${QWEN_OAUTH_DISCONTINUED}`);
    }
    const expiresIn = Number(data.expires_in ?? 6 * 3600);
    const refreshed = {
        access_token: String(data.access_token).trim(),
        refresh_token: String(data.refresh_token ?? tokens.refreshToken).trim(),
        token_type: String(data.token_type ?? 'Bearer').trim() || 'Bearer',
        resource_url: String(data.resource_url ?? 'portal.qwen.ai').trim() || 'portal.qwen.ai',
        expiry_date: Date.now() + Math.max(1, Number.isFinite(expiresIn) ? expiresIn : 6 * 3600) * 1000,
    };
    try { saveQwenCliTokens(refreshed); } catch { /* file owned by Qwen CLI; keep tokens in memory */ }
    return { accessToken: refreshed.access_token, refreshToken: refreshed.refresh_token, expiresAt: refreshed.expiry_date };
}

export async function ensureFreshQwenTokens(
    fetchImpl: FetchImpl = fetch,
    now: number = Date.now(),
): Promise<QwenCliTokens | null> {
    const tokens = readQwenCliTokens();
    if (!tokens) return null;
    if (tokens.expiresAt > 0 && tokens.expiresAt - now > REFRESH_SKEW_MS) return tokens;
    if (!tokens.refreshToken) return tokens.expiresAt > now ? tokens : null;
    try {
        return await refreshQwenCliTokens(tokens, fetchImpl);
    } catch {
        return tokens.expiresAt > now ? tokens : null;
    }
}
