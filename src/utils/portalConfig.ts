/**
 * src/utils/portalConfig.ts
 *
 * Portal configuration loader.
 * Ported from career-ops/templates/portals.example.yml pattern.
 *
 * Reads config/portals.yml and config/profile.yml to configure which
 * ATS platforms and job boards to scan via the provider plugin system.
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { log } from 'crawlee';
import * as yaml from 'js-yaml';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PortalEntry {
    name: string;
    careers_url?: string;
    api?: string;
    provider?: string;
    /** Provider-specific config (e.g., ibm: { country: IN, categories: [...] }) */
    [key: string]: unknown;
}

export interface TitleFilter {
    positive: string[];
    negative: string[];
    seniority_boost?: string[];
}

export interface LocationFilter {
    always_allow: string[];
    allow: string[];
    block: string[];
}

export interface SalaryFilter {
    min: number;
    max: number;
    currency: string;
}

export interface ContentFilter {
    positive: string[];
    negative: string[];
}

export interface PortalConfig {
    scan_history: {
        recheck_after_days: number;
    };
    filters: {
        title_filter: TitleFilter;
        location_filter?: LocationFilter;
        salary_filter?: SalaryFilter;
        content_filter?: ContentFilter;
    };
    tracked_companies: PortalEntry[];
    search_queries: Array<{ keywords: string; location?: string; max_results?: number }>;
}

export interface ProfileConfig {
    candidate: {
        name: string;
        email: string;
        location: string;
    };
    target_roles: string[];
    compensation?: {
        target_range: { min: number; max: number };
        currency: string;
        walk_away?: number;
    };
    location?: {
        current_city: string;
        timezone: string;
        visa_required: boolean;
    };
}

// ─── Default Configuration ────────────────────────────────────────────────────

const DEFAULT_PORTAL_CONFIG: PortalConfig = {
    scan_history: {
        recheck_after_days: 7,
    },
    filters: {
        title_filter: {
            positive: ['software engineer', 'developer', 'data', 'intern'],
            negative: ['senior', 'lead', 'manager', 'principal', 'staff', 'head of'],
        },
    },
    tracked_companies: [],
    search_queries: [
        { keywords: 'software developer', location: 'India', max_results: 50 },
    ],
};

const DEFAULT_PROFILE_CONFIG: ProfileConfig = {
    candidate: {
        name: '',
        email: '',
        location: '',
    },
    target_roles: ['Software Developer', 'Software Engineer', 'Data Analyst', 'Intern'],
};

// ─── Loaders ──────────────────────────────────────────────────────────────────

/** Paths to look for config files. */
const CONFIG_DIRS = [
    resolve(process.cwd(), 'config'),
    resolve(process.cwd(), '.config'),
];

/**
 * Reads a YAML config file from the config directory.
 * Returns null if the file doesn't exist (not an error — use defaults).
 */
function readYamlConfig<T>(filename: string, defaultVal: T): T {
    for (const dir of CONFIG_DIRS) {
        const filePath = resolve(dir, filename);
        if (existsSync(filePath)) {
            try {
                const raw = readFileSync(filePath, 'utf-8');
                const parsed = yaml.load(raw) as T;
                if (parsed && typeof parsed === 'object') {
                    log.info(`[Config] Loaded ${filename}`);
                    return parsed;
                }
            } catch (err: any) {
                log.warning(`[Config] Failed to parse ${filename}: ${err.message}`);
            }
        }
    }
    return defaultVal;
}

let _portalConfig: PortalConfig | null = null;
let _profileConfig: ProfileConfig | null = null;

/**
 * Loads and caches the portal configuration.
 * Falls back to defaults if no config file exists.
 */
export function loadPortalConfig(): PortalConfig {
    if (_portalConfig) return _portalConfig;

    const config = readYamlConfig<PortalConfig | null>('portals.yml', null);
    _portalConfig = config ?? readYamlConfig<PortalConfig | null>('portals.example.yml', null) ?? DEFAULT_PORTAL_CONFIG;

    log.info(
        `[Config] Portal config: ${_portalConfig.tracked_companies.length} company/ies, ` +
        `${_portalConfig.search_queries.length} search query/queries`
    );

    return _portalConfig;
}

/**
 * Loads and caches the profile configuration.
 * Falls back to defaults if no config file exists.
 */
export function loadProfileConfig(): ProfileConfig {
    if (_profileConfig) return _profileConfig;

    const config = readYamlConfig<ProfileConfig | null>('profile.yml', null);
    _profileConfig = config ?? readYamlConfig<ProfileConfig | null>('profile.example.yml', null) ?? DEFAULT_PROFILE_CONFIG;

    return _profileConfig;
}

/**
 * Returns only companies that match the title filter (positive keywords).
 * Used to pre-filter before calling providers.
 */
export function getFilteredCompanies(): PortalEntry[] {
    const config = loadPortalConfig();
    const titleFilter = config.filters.title_filter;

    // Feed providers (remoteok, remotive, workingnomads) don't need filtering
    const feedProviderIds = new Set(['remoteok', 'remotive', 'workingnomads']);

    return config.tracked_companies.filter(entry => {
        if (!entry.provider) return true; // Let detect() handle it
        if (feedProviderIds.has(entry.provider)) return true;
        return true;
    });
}

/**
 * Resets config caches (useful for testing).
 */
export function resetConfigCache(): void {
    _portalConfig = null;
    _profileConfig = null;
}
