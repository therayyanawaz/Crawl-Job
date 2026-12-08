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

export { makeHttpCtx };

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
    const allProviders = providers ?? (await loadProviders());

    // 1. Explicit provider
    if (entry.provider) {
        const match = allProviders.find(p => p.id === entry.provider);
        if (match) return match;
        log.warning(`[Providers] Explicit provider "${entry.provider}" not found for "${entry.name}"`);
        return null;
    }

    // 2. local-parser if configured with command/script
    if (entry.command || entry.script) {
        const localParser = allProviders.find(p => p.id === 'local-parser');
        if (localParser) return localParser;
    }

    // 3. Auto-detection
    for (const provider of allProviders) {
        if (typeof provider.detect === 'function') {
            try {
                const result = provider.detect(entry);
                if (result) return provider;
            } catch {
                // detection errors are non-fatal
            }
        }
    }

    return null;
}

/**
 * Fetches jobs from a specific portal entry using the resolved provider.
 */
export async function fetchJobsForEntry(
    entry: ProviderEntry,
    provider?: Provider
): Promise<Job[]> {
    const resolved = provider ?? (await resolveProvider(entry));
    if (!resolved) {
        log.warning(`[Providers] No provider found for "${entry.name}" — skipping`);
        return [];
    }

    const ctx = makeHttpCtx();
    try {
        const jobs = await resolved.fetch(entry, ctx);
        log.info(`[Providers] "${entry.name}" (${resolved.id}): ${jobs.length} jobs fetched`);
        return jobs;
    } catch (err: any) {
        log.warning(`[Providers] "${entry.name}" (${resolved.id}) fetch failed: ${err.message}`);
        return [];
    }
}

/**
 * Resets the provider cache (useful for testing).
 */
export function resetProviderCache(): void {
    _providers = null;
}
