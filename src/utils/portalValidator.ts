/**
 * src/utils/portalValidator.ts
 *
 * Schema/shape validator for portal configuration (portals.yml).
 * Ported from career-ops/validate-portals.mjs.
 *
 * Validates:
 *   1. Root config structure — must be a YAML object
 *   2. Filter definitions (title, location, content) — keyword lists
 *   3. search_queries — array structure
 *   4. tracked_companies — name, URLs, provider, parser fields
 *   5. Provider ID resolution — checks against loaded provider IDs
 *   6. Duplicate company name detection
 *   7. URL validity
 *
 * Usage:
 *   npm run validate:portals               # Validate config/portals.yml
 *   npm run validate:portals -- --self-test  # Run built-in self-test
 *   npm run validate:portals -- --file <path>  # Validate a specific file
 */

import { existsSync, readFileSync } from 'node:fs';
import { normalizePortalConfig } from './portalConfig.js';
import { resolve } from 'node:path';
import * as yaml from 'js-yaml';

// ─── Issue Types ──────────────────────────────────────────────────────────────

export interface ValidationIssue {
    path: string;
    message: string;
}

export interface ValidationResult {
    errors: ValidationIssue[];
    warnings: ValidationIssue[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function add(list: ValidationIssue[], path: string, message: string): void {
    list.push({ path, message });
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeName(value: unknown): string {
    return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function validateUrl(value: unknown, path: string, errors: ValidationIssue[]): void {
    if (value === undefined || value === null || value === '') return;
    if (typeof value !== 'string') {
        add(errors, path, 'must be a string URL');
        return;
    }
    try {
        const parsed = new URL(value);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            add(errors, path, `unsupported URL protocol: ${parsed.protocol}`);
        }
    } catch {
        add(errors, path, `invalid URL: ${value}`);
    }
}

function validateKeywordList(value: unknown, path: string, errors: ValidationIssue[]): void {
    if (value === undefined || value === null) return;
    const arr = Array.isArray(value) ? value : [value];
    for (const [idx, item] of arr.entries()) {
        if (typeof item !== 'string') {
            add(errors, `${path}[${idx}]`, 'keyword must be a string');
            continue;
        }
        if (item.trim() === '') {
            add(errors, `${path}[${idx}]`, 'keyword must not be empty');
        }
    }
}

function validateParser(value: unknown, path: string, errors: ValidationIssue[]): void {
    if (value === undefined || value === null) return;
    if (!isObject(value)) {
        add(errors, path, 'parser must be an object');
        return;
    }
    if (typeof value.command !== 'string' || (value.command as string).trim() === '') {
        add(errors, `${path}.command`, 'parser.command must be a non-empty string');
    }
    if (value.script !== undefined && (typeof value.script !== 'string' || (value.script as string).trim() === '')) {
        add(errors, `${path}.script`, 'parser.script must be a non-empty string when set');
    }
    if (value.args !== undefined && !Array.isArray(value.args)) {
        add(errors, `${path}.args`, 'parser.args must be an array when set');
    }
    if (value.timeout_ms !== undefined && (!Number.isFinite(Number(value.timeout_ms)) || Number(value.timeout_ms) <= 0)) {
        add(errors, `${path}.timeout_ms`, 'parser.timeout_ms must be a positive number when set');
    }
    if (value.max_buffer_bytes !== undefined && (!Number.isFinite(Number(value.max_buffer_bytes)) || Number(value.max_buffer_bytes) <= 0)) {
        add(errors, `${path}.max_buffer_bytes`, 'parser.max_buffer_bytes must be a positive number when set');
    }
}

// ─── Provider ID Loader ───────────────────────────────────────────────────────

/**
 * Loads provider IDs from the compiled dist/providers/ directory.
 * This mirrors how career-ops loaded provider IDs from the providers/ directory.
 */
async function loadProviderIds(): Promise<Set<string>> {
    const { readdirSync, existsSync: fsExists } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { pathToFileURL } = await import('node:url');

    const distDir = resolve(process.cwd(), 'dist', 'providers');
    const ids = new Set<string>();

    if (!fsExists(distDir)) return ids;

    const files = readdirSync(distDir)
        .filter(f => f.endsWith('.js') && !f.startsWith('_') && f !== 'index.js')
        .sort();

    for (const file of files) {
        try {
            const mod = await import(pathToFileURL(join(distDir, file)).href);
            if (mod.default?.id) ids.add(mod.default.id);
        } catch {
            // Skip modules that fail to import
        }
    }

    return ids;
}

// ─── Core Validator ───────────────────────────────────────────────────────────

/**
 * Validates a parsed portals.yml configuration object.
 *
 * @param config - The parsed YAML content (should be an object)
 * @param options - Optional provider IDs set for cross-validation
 * @returns ValidationResult with errors and warnings arrays
 */
export async function validatePortalsConfig(
    config: unknown,
    options: { providerIds?: Set<string> } = {}
): Promise<ValidationResult> {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];

    if (!isObject(config)) {
        add(errors, '<root>', 'portals config must be a YAML object');
        return { errors, warnings };
    }

    // ── title_filter ──────────────────────────────────────────────────────────
    // Filters live under `filters`. Legacy top-level filter keys are folded in
    // by normalizePortalConfig, so validating them as a second shape here would
    // let the validator accept a config the loader interprets differently.
    const filterSection = isObject(config.filters) ? config.filters as Record<string, unknown> : config;
    for (const legacyKey of ['title_filter', 'location_filter', 'salary_filter', 'content_filter']) {
        if (config.filters !== undefined && config[legacyKey] !== undefined) {
            add(warnings, legacyKey, `top-level ${legacyKey} is ignored because filters.${legacyKey} is set`);
        }
    }

    if (filterSection.title_filter !== undefined) {
        if (!isObject(filterSection.title_filter)) {
            add(errors, 'title_filter', 'title_filter must be an object');
        } else {
            validateKeywordList(filterSection.title_filter.positive, 'title_filter.positive', errors);
            validateKeywordList(filterSection.title_filter.negative, 'title_filter.negative', errors);
            if (filterSection.title_filter.seniority_boost !== undefined) {
                validateKeywordList(filterSection.title_filter.seniority_boost, 'title_filter.seniority_boost', errors);
            }
        }
    }

    // ── location_filter ───────────────────────────────────────────────────────
    if (filterSection.location_filter !== undefined) {
        if (!isObject(filterSection.location_filter)) {
            add(errors, 'location_filter', 'location_filter must be an object');
        } else {
            validateKeywordList(filterSection.location_filter.always_allow, 'location_filter.always_allow', errors);
            validateKeywordList(filterSection.location_filter.allow, 'location_filter.allow', errors);
            validateKeywordList(filterSection.location_filter.block, 'location_filter.block', errors);
        }
    }

    // ── content_filter ────────────────────────────────────────────────────────
    if (filterSection.content_filter !== undefined) {
        if (!isObject(filterSection.content_filter)) {
            add(errors, 'content_filter', 'content_filter must be an object');
        } else {
            validateKeywordList(filterSection.content_filter.positive, 'content_filter.positive', errors);
            validateKeywordList(filterSection.content_filter.negative, 'content_filter.negative', errors);
        }
    }

    // ── salary_filter ─────────────────────────────────────────────────────────
    if (filterSection.salary_filter !== undefined) {
        if (!isObject(filterSection.salary_filter)) {
            add(errors, 'salary_filter', 'salary_filter must be an object');
        } else {
            if (filterSection.salary_filter.min !== undefined && (!Number.isFinite(Number(filterSection.salary_filter.min)) || Number(filterSection.salary_filter.min) < 0)) {
                add(errors, 'salary_filter.min', 'salary_filter.min must be a non-negative number when set');
            }
            if (filterSection.salary_filter.max !== undefined && (!Number.isFinite(Number(filterSection.salary_filter.max)) || Number(filterSection.salary_filter.max) < 0)) {
                add(errors, 'salary_filter.max', 'salary_filter.max must be a non-negative number when set');
            }
            if (filterSection.salary_filter.currency !== undefined && typeof filterSection.salary_filter.currency !== 'string') {
                add(errors, 'salary_filter.currency', 'salary_filter.currency must be a string when set');
            }
        }
    }

    // ── scan_history ──────────────────────────────────────────────────────────
    if (config.scan_history !== undefined) {
        if (!isObject(config.scan_history)) {
            add(errors, 'scan_history', 'scan_history must be an object');
        } else {
            if (config.scan_history.recheck_after_days !== undefined &&
                (!Number.isFinite(Number(config.scan_history.recheck_after_days)) || Number(config.scan_history.recheck_after_days) < 0)) {
                add(errors, 'scan_history.recheck_after_days', 'recheck_after_days must be a non-negative number when set');
            }
        }
    }

    // ── search_queries ────────────────────────────────────────────────────────
    if (config.search_queries !== undefined && !Array.isArray(config.search_queries)) {
        add(errors, 'search_queries', 'search_queries must be an array when set');
    }

    if (Array.isArray(config.search_queries)) {
        for (const [idx, q] of config.search_queries.entries()) {
            if (!isObject(q)) {
                add(errors, `search_queries[${idx}]`, 'each search query must be an object');
                continue;
            }
            if (typeof q.keywords !== 'string' || (q.keywords as string).trim() === '') {
                add(errors, `search_queries[${idx}].keywords`, 'search query must have a non-empty keywords string');
            }
        }
    }

    // ── tracked_companies ─────────────────────────────────────────────────────
    if (config.tracked_companies !== undefined && !Array.isArray(config.tracked_companies)) {
        add(errors, 'tracked_companies', 'tracked_companies must be an array when set');
    }

    const seenEnabledNames = new Map<string, string>();
    const companies = Array.isArray(config.tracked_companies) ? config.tracked_companies : [];

    for (const [idx, company] of companies.entries()) {
        const base = `tracked_companies[${idx}]`;

        if (!isObject(company)) {
            add(errors, base, 'company entry must be an object');
            continue;
        }

        if (company.enabled === false) continue;

        // Name
        if (typeof company.name !== 'string' || (company.name as string).trim() === '') {
            add(errors, `${base}.name`, 'enabled company must have a non-empty string name');
        } else {
            const normalized = normalizeName(company.name);
            if (seenEnabledNames.has(normalized)) {
                add(warnings, `${base}.name`, `duplicate enabled company name also seen at ${seenEnabledNames.get(normalized)}`);
            } else {
                seenEnabledNames.set(normalized, `${base}.name`);
            }
        }

        // URLs
        validateUrl(company.careers_url, `${base}.careers_url`, errors);
        validateUrl(company.api, `${base}.api`, errors);

        // Provider
        if (company.provider !== undefined) {
            if (typeof company.provider !== 'string' || (company.provider as string).trim() === '') {
                add(errors, `${base}.provider`, 'provider must be a non-empty string when set');
            } else if (options.providerIds && !options.providerIds.has(company.provider as string)) {
                add(errors, `${base}.provider`, `unknown provider "${company.provider}"`);
            }
        }

        // Parser
        validateParser(company.parser, `${base}.parser`, errors);

        // Provider-specific configs
        if (company.arbeitsagentur !== undefined) {
            if (!isObject(company.arbeitsagentur)) {
                add(errors, `${base}.arbeitsagentur`, 'arbeitsagentur config must be an object');
            } else {
                const aa = company.arbeitsagentur as Record<string, unknown>;
                if (aa.keywords !== undefined) {
                    validateKeywordList(aa.keywords, `${base}.arbeitsagentur.keywords`, errors);
                }
                if (aa.wo !== undefined && typeof aa.wo !== 'string') {
                    add(errors, `${base}.arbeitsagentur.wo`, 'wo must be a string when set');
                }
                if (aa.umkreis !== undefined && (!Number.isFinite(Number(aa.umkreis)) || Number(aa.umkreis) < 0)) {
                    add(errors, `${base}.arbeitsagentur.umkreis`, 'umkreis must be a non-negative number when set');
                }
                if (aa.days !== undefined && (!Number.isFinite(Number(aa.days)) || Number(aa.days) < 1)) {
                    add(errors, `${base}.arbeitsagentur.days`, 'days must be a positive number when set');
                }
            }
        }

        if (company.searchKeywords !== undefined && typeof company.searchKeywords !== 'string') {
            add(errors, `${base}.searchKeywords`, 'searchKeywords must be a string when set');
        }

        if (company.countryCode !== undefined && typeof company.countryCode !== 'string') {
            add(errors, `${base}.countryCode`, 'countryCode must be a string when set');
        }

        if (company.siteKey !== undefined && typeof company.siteKey !== 'string') {
            add(errors, `${base}.siteKey`, 'siteKey must be a string when set');
        }

        if (company.campaign !== undefined && typeof company.campaign !== 'string') {
            add(errors, `${base}.campaign`, 'campaign must be a string when set');
        }

        if (company.maxPages !== undefined && (!Number.isFinite(Number(company.maxPages)) || Number(company.maxPages) < 1)) {
            add(errors, `${base}.maxPages`, 'maxPages must be a positive number when set');
        }

        if (company.pageSize !== undefined && (!Number.isFinite(Number(company.pageSize)) || Number(company.pageSize) < 1)) {
            add(errors, `${base}.pageSize`, 'pageSize must be a positive number when set');
        }
    }

    return { errors, warnings };
}

// ─── File Validation ──────────────────────────────────────────────────────────

/**
 * Validates a portals.yml file at the given path.
 *
 * @param filePath - Absolute path to a portals.yml file
 * @returns Validation result with errors and warnings
 */
export async function validatePortalsFile(filePath: string): Promise<ValidationResult & { found: boolean }> {
    if (!existsSync(filePath)) {
        return { found: false, errors: [], warnings: [] };
    }

    const providerIds = await loadProviderIds();
    const raw = readFileSync(filePath, 'utf-8');
    let parsed: unknown;

    try {
        parsed = yaml.load(raw);
    } catch (err: any) {
        return {
            found: true,
            errors: [{ path: '<root>', message: `YAML parse error: ${err.message}` }],
            warnings: [],
        };
    }

    // Validate the normalized document, not the raw one: the validator must see
    // exactly the shape the loader hands to the scanner and crawler.
    const { config, warnings: normalizationWarnings } = normalizePortalConfig(parsed);
    const result = await validatePortalsConfig(config, { providerIds });
    return {
        found: true,
        errors: result.errors,
        warnings: [
            ...normalizationWarnings.map((message) => ({ path: '<root>', message })),
            ...result.warnings,
        ],
    };
}

// ─── Self-Test ────────────────────────────────────────────────────────────────

/**
 * Runs a built-in self-test to verify the validator itself works correctly.
 */
export async function runSelfTest(): Promise<void> {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    const tmp = mkdtempSync(join(tmpdir(), 'crawl-job-validate-portals-self-test-'));
    try {
        const file = join(tmp, 'bad.yml');
        writeFileSync(file, `
title_filter:
  positive: ["AI", ""]
tracked_companies:
  - name: "Acme"
    provider: "not-real"
    careers_url: "https://jobs.lever.co/acme"
`, 'utf-8');

        const result = await validatePortalsFile(file);

        // Expect at least 1 error (the empty keyword and the unknown provider)
        if (result.errors.length < 1) {
            throw new Error(`expected at least 1 error, got ${result.errors.length}: ${JSON.stringify(result.errors)}`);
        }

        console.log('✓ validate:portals self-test passed');
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

// ─── Formatting ───────────────────────────────────────────────────────────────

function formatIssue(issue: ValidationIssue): string {
    return `${issue.path}: ${issue.message}`;
}

export function printValidationResult(result: ValidationResult): void {
    for (const warning of result.warnings) {
        console.log(`  ⚠ ${formatIssue(warning)}`);
    }
    for (const error of result.errors) {
        console.log(`  ❌ ${formatIssue(error)}`);
    }
    console.log(`\n  ${result.errors.length} errors, ${result.warnings.length} warnings`);
}

// No main() here — CLI dispatch is handled by pipeline.ts via the 'validate' command.
