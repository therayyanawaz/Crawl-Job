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

export interface PortalFilters {
    title_filter: TitleFilter;
    location_filter?: LocationFilter;
    salary_filter?: SalaryFilter;
    content_filter?: ContentFilter;
}

export interface PortalConfig {
    scan_history: {
        recheck_after_days: number;
    };
    /** Canonical location for every filter. Always populated after normalization. */
    filters: PortalFilters;
    /**
     * Input-only legacy location. Older configs put the filters at the top level;
     * `normalizePortalConfig` folds them into `filters` and removes them here, so
     * no reader can observe two different filter sets.
     */
    title_filter?: TitleFilter;
    location_filter?: LocationFilter;
    salary_filter?: SalaryFilter;
    content_filter?: ContentFilter;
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

const FILTER_KEYS = ['title_filter', 'location_filter', 'salary_filter', 'content_filter'] as const;

/**
 * Folds top-level filters into `filters` so every consumer reads one shape.
 *
 * Precedence is explicit: a nested value wins over the legacy top-level value.
 * When both are present and disagree, the nested one is used and the conflict
 * is reported so the operator learns the file has a dead duplicate.
 */
export function normalizePortalConfig(raw: unknown): { config: PortalConfig; warnings: string[] } {
    const warnings: string[] = [];
    const source = (raw && typeof raw === 'object' ? { ...(raw as Record<string, any>) } : {}) as Record<string, any>;
    const nested: Record<string, any> = { ...(source.filters && typeof source.filters === 'object' ? source.filters : {}) };

    for (const key of FILTER_KEYS) {
        const legacy = source[key];
        if (legacy === undefined) continue;
        if (nested[key] === undefined) {
            nested[key] = legacy;
        } else if (JSON.stringify(nested[key]) !== JSON.stringify(legacy)) {
            warnings.push(`filters.${key} and top-level ${key} disagree; the nested value is used`);
        }
        delete source[key];
    }

    source.scan_history = source.scan_history ?? DEFAULT_PORTAL_CONFIG.scan_history;
    source.tracked_companies = Array.isArray(source.tracked_companies) ? source.tracked_companies : [];
    source.search_queries = Array.isArray(source.search_queries) ? source.search_queries : [];
    source.filters = {
        title_filter: nested.title_filter ?? DEFAULT_PORTAL_CONFIG.filters.title_filter,
        ...(nested.location_filter === undefined ? {} : { location_filter: nested.location_filter }),
        ...(nested.salary_filter === undefined ? {} : { salary_filter: nested.salary_filter }),
        ...(nested.content_filter === undefined ? {} : { content_filter: nested.content_filter }),
    };

    return { config: source as PortalConfig, warnings };
}

let _portalConfig: PortalConfig | null = null;
let _profileConfig: ProfileConfig | null = null;

/**
 * Loads and caches the portal configuration.
 * Falls back to defaults if no config file exists.
 */
export function loadPortalConfig(): PortalConfig {
    if (_portalConfig) return _portalConfig;
    // A deployed portalConfig must also serve validator/scanner/crawler callers.


    const raw = readYamlConfig<Record<string, unknown> | null>('portals.yml', null)
        ?? readYamlConfig<Record<string, unknown> | null>('portals.example.yml', null);

    if (raw) {
        const { config, warnings } = normalizePortalConfig(raw);
        _portalConfig = config;
        for (const warning of warnings) log.warning(`[Config] portals.yml: ${warning}`);
    } else {
        _portalConfig = DEFAULT_PORTAL_CONFIG;
    }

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
 * Returns the configured tracked companies, in file order.
 *
 * Title filtering is applied per job by `filterJobs`, not here.
 */
export function getFilteredCompanies(): PortalEntry[] {
    // Kept as the pre-fetch company selection. Job-level filtering happens in
    // filterPipeline once titles are known; there is no company-level title
    // signal, so this must not pretend to filter.
    return loadPortalConfig().tracked_companies;
}

/**
 * Resets config caches (useful for testing).
 */
export function resetConfigCache(): void {
    _portalConfig = null;
    _profileConfig = null;
}
