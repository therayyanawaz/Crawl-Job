/**
 * src/providers/index.ts
 *
 * Plugin-based provider loader.
 * Ported from career-ops/scan.mjs (dynamic loading mechanism).
 *
 * Dynamically discovers and loads all provider modules from the providers/
 * directory, excluding files prefixed with '_'.
 */

import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { log } from 'crawlee';
import type { Provider, ProviderEntry, Job, ProviderContext } from './_types.js';
import { makeHttpCtx } from './_http.js';
import { resolveProviderEntry } from './resolve.js';
import { normalizeProviderEntry } from './resolve.js';
import type { ProviderResolution } from './resolve.js';

export { makeHttpCtx, resolveProviderEntry, normalizeProviderEntry };
export type { ProviderResolution };

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Provider Registry ───────────────────────────────────────────────────────

let _providers: Provider[] | null = null;

/**
 * Dynamically loads all provider modules from the providers/ directory.
 * Skips files prefixed with '_' (shared utilities).
 */
export async function loadProviders(): Promise<Provider[]> {
    if (_providers) return _providers;

    const providersDir = join(__dirname);
    const entries = readdirSync(providersDir)
        .filter(f => f.endsWith('.ts') || f.endsWith('.js'))
        .filter(f => !f.startsWith('_'))
        .filter(f => f !== 'index.ts' && f !== 'index.js')
        .sort(); // Deterministic loading order

    const providers: Provider[] = [];

    for (const file of entries) {
        const filePath = join(providersDir, file);
        try {
            // A bare filesystem path is not a valid ESM specifier: on Windows it
            // parses as the "c:" scheme and every provider fails to load.
            const mod = await import(pathToFileURL(filePath).href);
            const provider: Provider | undefined = mod.default ?? mod.provider;
            if (provider && typeof provider.id === 'string' && typeof provider.fetch === 'function') {
                providers.push(provider);
                log.debug(`[Providers] Loaded: ${provider.id} (from ${file})`);
            }
        } catch (err: any) {
            log.warning(`[Providers] Failed to load ${file}: ${err.message}`);
        }
    }

    log.info(`[Providers] Loaded ${providers.length} provider(s): ${providers.map(p => p.id).join(', ')}`);
    _providers = providers;
    return providers;
}

/**
 * Resolves which provider should handle a given portal entry.
 * Priority:
 *   1. Explicit provider field in entry config
 *   2. local-parser if configured with command/script
 *   3. Auto-detection via provider.detect()
 */
export async function resolveProvider(
    entry: ProviderEntry,
    providers?: Provider[]
): Promise<Provider | null> {
    const resolution = await resolveEntry(entry, providers);
    return resolution.outcome === 'resolved' ? resolution.provider : null;
}

/**
 * Full resolution for callers that must distinguish unsupported, ambiguous and
 * misconfigured entries from a provider that simply returned zero jobs.
 */
export async function resolveEntry(
    entry: ProviderEntry,
    providers?: Provider[]
): Promise<ProviderResolution> {
    const allProviders = providers ?? (await loadProviders());
    const resolution = resolveProviderEntry(entry, allProviders);

    if (resolution.outcome !== 'resolved') {
        log.warning(`[Providers] "${entry?.name ?? 'unnamed'}": ${resolution.outcome} — ${resolution.reason}`);
    }

    return resolution;
}

/**
 * Fetches jobs from a specific portal entry using the resolved provider.
 */
export interface EntryFetchResult {
    resolution: ProviderResolution;
    jobs: Job[];
    error?: string;
}

/**
 * Fetch one entry and keep the reason when nothing was fetched. The resolved
 * (detected) entry is what reaches fetch(), so provider-added fields such as
 * `api` or `workableSlug` are never lost.
 */
export async function fetchEntryResult(
    entry: ProviderEntry,
    provider?: Provider
): Promise<EntryFetchResult> {
    // An injected provider still runs its own detection, so a caller that
    // already knows the provider cannot lose fields like `api` or the slug.
    const resolution = provider
        ? resolveProviderEntry(entry, [provider])
        : await resolveEntry(entry);

    if (resolution.outcome !== 'resolved') {
        return { resolution, jobs: [] };
    }

    const ctx = makeHttpCtx();
    try {
        const jobs = await resolution.provider.fetch(resolution.entry, ctx);
        log.info(`[Providers] "${resolution.entry.name}" (${resolution.provider.id}): ${jobs.length} jobs fetched`);
        return { resolution, jobs };
    } catch (err: any) {
        const message = err?.message ?? 'unknown error';
        log.warning(`[Providers] "${resolution.entry.name}" (${resolution.provider.id}) fetch failed: ${message}`);
        return { resolution, jobs: [], error: message };
    }
}

export async function fetchJobsForEntry(
    entry: ProviderEntry,
    provider?: Provider
): Promise<Job[]> {
    const result = await fetchEntryResult(entry, provider);
    return result.jobs;
}

/**
 * Resets the provider cache (useful for testing).
 */
export function resetProviderCache(): void {
    _providers = null;
}
