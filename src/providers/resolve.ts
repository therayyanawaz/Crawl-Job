/**
 * src/providers/resolve.ts
 *
 * One authoritative provider resolution: a portal entry becomes either a
 * resolved provider plus the entry it detected (with its api/slug fields), or
 * an explicit non-success outcome. Detection output is never silently dropped,
 * and an entry is never guessed from a company display name.
 */

import type { Provider, ProviderEntry } from './_types.js';

export type ResolutionOutcome = 'resolved' | 'unsupported' | 'misconfigured' | 'ambiguous';

export interface ResolvedResolution {
    outcome: 'resolved';
    provider: Provider;
    /** The detected entry: detection fields such as `api` are applied here. */
    entry: ProviderEntry;
    detection: 'explicit' | 'detected';
}

export interface UnsupportedResolution {
    outcome: 'unsupported';
    entry: ProviderEntry;
    reason: string;
}

export interface MisconfiguredResolution {
    outcome: 'misconfigured';
    entry: ProviderEntry;
    providerId?: string;
    reason: string;
}

export interface AmbiguousResolution {
    outcome: 'ambiguous';
    entry: ProviderEntry;
    candidates: string[];
    reason: string;
}

export type ProviderResolution =
    | ResolvedResolution
    | UnsupportedResolution
    | MisconfiguredResolution
    | AmbiguousResolution;

export class ProviderEntryError extends Error {}

const HTTP_URL_RE = /^https?:\/\/[^\s]+$/i;

function trimmedString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validates and normalizes an entry without mutating the caller's object.
 * Unknown extra fields pass through unchanged; known fields are trimmed and
 * URLs must be absolute http(s).
 */
export function normalizeProviderEntry(raw: ProviderEntry): ProviderEntry {
    if (!raw || typeof raw !== 'object') {
        throw new ProviderEntryError('portal entry is not an object');
    }

    const name = trimmedString(raw.name);
    if (!name) {
        throw new ProviderEntryError('portal entry has no name');
    }

    const entry: ProviderEntry = { ...raw, name };

    const careersUrl = trimmedString(raw.careers_url);
    if (careersUrl !== undefined) {
        if (!HTTP_URL_RE.test(careersUrl)) {
            throw new ProviderEntryError(`careers_url "${careersUrl}" is not an absolute http(s) URL`);
        }
        entry.careers_url = careersUrl;
    }

    const api = trimmedString(raw.api);
    if (api !== undefined) {
        if (!HTTP_URL_RE.test(api)) {
            throw new ProviderEntryError(`api "${api}" is not an absolute http(s) URL`);
        }
        entry.api = api;
    }

    const providerId = trimmedString(raw.provider);
    if (providerId !== undefined) {
        entry.provider = providerId;
    }

    return entry;
}

function findExplicitProvider(allProviders: Provider[], providerId: string): Provider | undefined {
    const wanted = providerId.trim().toLowerCase();
    return allProviders.find((provider) => provider.id.toLowerCase() === wanted);
}

function entryLooksLocalScript(entry: ProviderEntry): boolean {
    return typeof entry.command === 'string' || typeof entry.script === 'string';
}

/**
 * Resolve one entry.
 *
 * Priority: explicit `provider` field, then a configured local command/script,
 * then auto-detection. Auto-detection never uses a company display name to
 * select an aggregate feed. If two providers claim the same entry the answer is
 * "ambiguous", not the first match.
 */
export function resolveProviderEntry(
    rawEntry: ProviderEntry,
    allProviders: Provider[]
): ProviderResolution {
    let entry: ProviderEntry;
    try {
        entry = normalizeProviderEntry(rawEntry);
    } catch (error) {
        return {
            outcome: 'misconfigured',
            entry: rawEntry,
            reason: error instanceof Error ? error.message : 'invalid portal entry'
        };
    }

    const explicitId = typeof entry.provider === 'string' ? entry.provider : undefined;

    if (explicitId) {
        const provider = findExplicitProvider(allProviders, explicitId);
        if (!provider) {
            return {
                outcome: 'misconfigured',
                entry,
                providerId: explicitId,
                reason: `provider "${explicitId}" is not available`
            };
        }

        let detectedEntry = entry;
        if (typeof provider.detect === 'function') {
            try {
                const detected = provider.detect(entry);
                if (detected) detectedEntry = detected;
            } catch (error) {
                return {
                    outcome: 'misconfigured',
                    entry,
                    providerId: provider.id,
                    reason: `detect() for "${provider.id}" failed: ${error instanceof Error ? error.message : 'unknown error'}`
                };
            }
        }

        return { outcome: 'resolved', provider, entry: detectedEntry, detection: 'explicit' };
    }

    if (entryLooksLocalScript(entry)) {
        const localParser = allProviders.find((provider) => provider.id === 'local-parser');
        if (!localParser) {
            return {
                outcome: 'misconfigured',
                entry,
                providerId: 'local-parser',
                reason: 'entry has a command/script but the local-parser provider is not available'
            };
        }

        return { outcome: 'resolved', provider: localParser, entry, detection: 'explicit' };
    }

    const matches: Array<{ provider: Provider; entry: ProviderEntry }> = [];

    for (const provider of allProviders) {
        if (typeof provider.detect !== 'function') continue;

        try {
            const detected = provider.detect(entry);
            if (detected) matches.push({ provider, entry: detected });
        } catch {
            // A failing detect() is not evidence that this provider matched.
        }
    }

    if (matches.length === 0) {
        return {
            outcome: 'unsupported',
            entry,
            reason: 'no provider recognised this entry; set an explicit provider field'
        };
    }

    if (matches.length > 1) {
        return {
            outcome: 'ambiguous',
            entry,
            candidates: matches.map((match) => match.provider.id).sort(),
            reason: 'more than one provider claimed this entry; set an explicit provider field'
        };
    }

    const [match] = matches;
    return { outcome: 'resolved', provider: match.provider, entry: match.entry, detection: 'detected' };
}
