/**
 * W28 — an extraction cache keyed by what actually determines the answer.
 *
 * The old cache was keyed by the page content alone and stored the provider
 * and model only as decoration, so a second run with a different model
 * received the first model's output and the log claimed a hit for a model
 * that never produced it.
 *
 * Entries now carry a schema version and a full scope (provider, model,
 * prompt version, source). A miss is any mismatch, an unreadable entry is
 * quarantined rather than trusted, writes are atomic, and expired entries are
 * pruned so the directory cannot grow forever.
 */

import crypto from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { llmCacheDir } from './statePaths.js';

const CACHE_DIR = llmCacheDir();
const CACHE_TTL_MS = 1000 * 60 * 60 * 24;
const MAX_ENTRIES = Number(process.env.LLM_CACHE_MAX_ENTRIES ?? 2000);
export const CACHE_SCHEMA_VERSION = 2;

export interface CacheScope {
    provider: string;
    modelId: string;
    /** Bump when the extraction prompt or schema changes. */
    promptVersion: string;
    source?: string;
}

export interface CacheEntry {
    schemaVersion: number;
    scope: CacheScope;
    jobs: unknown[];
    cachedAt: number;
    provider: string;
    modelId: string;
}

export interface CacheLookup {
    entry: CacheEntry | null;
    hit: boolean;
    reason: 'hit' | 'miss' | 'expired' | 'scope-mismatch' | 'corrupt' | 'version-mismatch';
}

function getCachePath(key: string): string {
    return path.join(CACHE_DIR, `${key}.json`);
}

export function hashContent(html: string): string {
    return crypto.createHash('sha256').update(html).digest('hex').slice(0, 16);
}

/** The key is content + every input that changes the result. */
export function cacheKey(html: string, scope: CacheScope): string {
    return crypto
        .createHash('sha256')
        .update([CACHE_SCHEMA_VERSION, hashContent(html), scope.provider, scope.modelId, scope.promptVersion, scope.source ?? ''].join('\u0000'))
        .digest('hex')
        .slice(0, 32);
}

function quarantine(filepath: string): void {
    try {
        renameSync(filepath, `${filepath}.corrupt.${Date.now()}`);
    } catch {
        try { rmSync(filepath, { force: true }); } catch { /* best effort */ }
    }
}

export function getCachedResult(html: string, scope: CacheScope): CacheLookup {
    const filepath = getCachePath(cacheKey(html, scope));
    if (!existsSync(filepath)) return { entry: null, hit: false, reason: 'miss' };

    let entry: CacheEntry;
    try {
        entry = JSON.parse(readFileSync(filepath, 'utf8')) as CacheEntry;
    } catch {
        quarantine(filepath);
        return { entry: null, hit: false, reason: 'corrupt' };
    }

    const validShape =
        entry &&
        entry.schemaVersion === CACHE_SCHEMA_VERSION &&
        Array.isArray(entry.jobs) &&
        typeof entry.cachedAt === 'number' &&
        entry.scope &&
        typeof entry.scope.provider === 'string';
    if (!validShape) {
        quarantine(filepath);
        return { entry: null, hit: false, reason: 'version-mismatch' };
    }

    const sameScope =
        entry.scope.provider === scope.provider &&
        entry.scope.modelId === scope.modelId &&
        entry.scope.promptVersion === scope.promptVersion &&
        (entry.scope.source ?? '') === (scope.source ?? '');
    if (!sameScope) return { entry: null, hit: false, reason: 'scope-mismatch' };

    if (Date.now() - entry.cachedAt > CACHE_TTL_MS) return { entry: null, hit: false, reason: 'expired' };

    return { entry, hit: true, reason: 'hit' };
}

export function setCachedResult(html: string, jobs: unknown[], scope: CacheScope): void {
    const dir = CACHE_DIR;
    try {
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        const filepath = getCachePath(cacheKey(html, scope));
        const entry: CacheEntry = {
            schemaVersion: CACHE_SCHEMA_VERSION,
            scope,
            jobs,
            cachedAt: Date.now(),
            provider: scope.provider,
            modelId: scope.modelId,
        };
        const tmp = `${filepath}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(entry));
        renameSync(tmp, filepath);
        pruneCache();
    } catch (err) {
        console.warn(`[LLMCache] Failed to write cache: ${(err as Error).message}`);
    }
}

export interface PruneResult { scanned: number; removed: number; }

/** Removes expired and unreadable entries, then enforces the entry cap (oldest first). */
export function pruneCache(): PruneResult {
    if (!existsSync(CACHE_DIR)) return { scanned: 0, removed: 0 };
    let scanned = 0;
    let removed = 0;
    const live: Array<{ path: string; cachedAt: number }> = [];
    try {
        for (const name of readdirSync(CACHE_DIR)) {
            if (!name.endsWith('.json')) continue;
            const filepath = path.join(CACHE_DIR, name);
            scanned++;
            try {
                const entry = JSON.parse(readFileSync(filepath, 'utf8')) as CacheEntry;
                const expired = typeof entry.cachedAt !== 'number' || Date.now() - entry.cachedAt > CACHE_TTL_MS;
                if (expired || entry.schemaVersion !== CACHE_SCHEMA_VERSION) {
                    rmSync(filepath, { force: true });
                    removed++;
                } else {
                    live.push({ path: filepath, cachedAt: entry.cachedAt });
                }
            } catch {
                quarantine(filepath);
                removed++;
            }
        }
        if (live.length > MAX_ENTRIES) {
            live.sort((a, b) => a.cachedAt - b.cachedAt);
            for (const stale of live.slice(0, live.length - MAX_ENTRIES)) {
                rmSync(stale.path, { force: true });
                removed++;
            }
        }
    } catch (err) {
        console.warn(`[LLMCache] Prune failed: ${(err as Error).message}`);
    }
    return { scanned, removed };
}

export function getCacheStats(): { entries: number; sizeKB: number } {
    if (!existsSync(CACHE_DIR)) return { entries: 0, sizeKB: 0 };
    try {
        const files = readdirSync(CACHE_DIR).filter((f) => f.endsWith('.json'));
        const totalBytes = files.reduce((sum, f) => sum + statSync(path.join(CACHE_DIR, f)).size, 0);
        return { entries: files.length, sizeKB: Math.round(totalBytes / 1024) };
    } catch {
        return { entries: 0, sizeKB: 0 };
    }
}
