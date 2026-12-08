import '../config/env.js'; // validate configuration before any command logic
/**
 * src/utils/normalizeStatuses.ts
 *
 * Status normalization — maps raw status strings to canonical pipeline states.
 * Ported from career-ops/normalize-statuses.mjs.
 *
 * Uses the state definitions in config/states.yml to provide the canonical
 * state set and their aliases.
 *
 * Usage:
 *   npm run normalize:statuses              # Print status distribution
 *   npm run normalize:statuses -- --fix     # Normalize in DB
 *   npm run normalize:statuses -- --dry-run # Preview changes
 */

import { query, pingDb, closeDb } from './db.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as yaml from 'js-yaml';
import { log } from 'crawlee';
import { isDirectExecution } from './entrypoint.js';

// ─── Canonical States ─────────────────────────────────────────────────────────

export interface StateDefinition {
    id: string;
    label: string;
    aliases: string[];
    description: string;
    category: 'active' | 'inactive' | 'uncertain' | 'unverified';
}

/** Canonical state IDs that we recognize. */
const CANONICAL_STATES = new Set([
    'live', 'expired', 'bot_challenge', 'uncertain', 'never_checked',
]);

/** Mapping from alias → canonical state ID. Loaded from states.yml or hardcoded fallback. */
let aliasMap: Record<string, string> | null = null;

function loadAliasMap(): Record<string, string> {
    if (aliasMap) return aliasMap;

    // Try loading from config/states.yml using js-yaml
    const yamlPaths = [
        resolve(process.cwd(), 'config', 'states.yml'),
        resolve(process.cwd(), 'config', 'states.example.yml'),
    ];

    for (const yamlPath of yamlPaths) {
        if (existsSync(yamlPath)) {
            try {
                const raw = readFileSync(yamlPath, 'utf-8');
                const parsed: any = yaml.load(raw);
                if (parsed?.states && Array.isArray(parsed.states)) {
                    const map: Record<string, string> = {};
                    for (const state of parsed.states) {
                        if (state.id && state.aliases) {
                            const id = String(state.id).toLowerCase();
                            for (const alias of state.aliases) {
                                map[String(alias).toLowerCase()] = id;
                            }
                        }
                    }
                    if (Object.keys(map).length > 0) {
                        aliasMap = map;
                        return map;
                    }
                }
            } catch {
                // Fall through to hardcoded defaults
            }
        }
    }

    // Hardcoded fallback matching config/states.yml
    aliasMap = {
        'active': 'live', 'open': 'live', 'available': 'live',
        'closed': 'expired', 'filled': 'expired', 'dead': 'expired',
        'removed': 'expired', 'gone': 'expired',
        'blocked': 'bot_challenge', 'captcha': 'bot_challenge',
        'cloudflare': 'bot_challenge', 'rate_limited': 'bot_challenge',
        'unknown': 'uncertain', 'pending': 'uncertain', 'maybe': 'uncertain',
        'unverified': 'never_checked', 'new': 'never_checked',
    };
    return aliasMap;
}

/**
 * Normalizes a raw status string to its canonical form.
 * If the status is already canonical, returns it unchanged.
 * If no alias matches, returns 'uncertain'.
 */
export function normalizeStatus(raw: string | null | undefined): string {
    if (!raw || typeof raw !== 'string') return 'never_checked';

    const trimmed = raw.trim().toLowerCase();

    // Already canonical
    if (CANONICAL_STATES.has(trimmed)) return trimmed;

    // Check aliases
    const map = loadAliasMap();
    return map[trimmed] ?? 'uncertain';
}

/**
 * Returns the complete set of canonical state IDs.
 */
export function getCanonicalStates(): string[] {
    return [...CANONICAL_STATES];
}

// ─── DB Operations ────────────────────────────────────────────────────────────

interface StatusDistribution {
    status: string;
    count: number;
}

/**
 * Checks if DB is reachable. Throws if not.
 */
async function ensureDb(): Promise<void> {
    const alive = await pingDb();
    if (!alive) {
        throw new Error('PostgreSQL unreachable — check .env configuration');
    }
}

/**
 * Fetches the current liveness_status distribution from the jobs table.
 */
export async function getStatusDistribution(): Promise<StatusDistribution[]> {
    await ensureDb();
    try {
        const { rows } = await query(`
            SELECT COALESCE(liveness_status, 'never_checked') AS status, COUNT(*)::int AS count
            FROM jobs
            GROUP BY liveness_status
            ORDER BY COUNT(*) DESC
        `);
        return rows as StatusDistribution[];
    } catch (err: any) {
        throw new Error(`Failed to query status distribution: ${err.message}`);
    }
}

/**
 * Scans the jobs table for non-canonical statuses and returns a summary.
 */
export async function scanNonCanonicalStatuses(): Promise<{
    total: number;
    nonCanonical: number;
    mapping: Record<string, number>;
}> {
    const distribution = await getStatusDistribution();
    const mapping: Record<string, number> = {};
    let nonCanonical = 0;
    let total = 0;

    for (const row of distribution) {
        total += row.count;
        if (!CANONICAL_STATES.has(row.status)) {
            nonCanonical += row.count;
            mapping[row.status] = row.count;
        }
    }

    return { total, nonCanonical, mapping };
}

/**
 * Fixes non-canonical statuses in the DB by normalizing them.
 * Only runs if fixMode is true.
 */
export async function fixNonCanonicalStatuses(dryRun: boolean = false): Promise<{
    fixed: number;
    errors: number;
}> {
    await ensureDb();
    const { rows } = await query(`
        SELECT id, liveness_status
        FROM jobs
        WHERE liveness_status IS NOT NULL
          AND liveness_status NOT IN ('live', 'expired', 'bot_challenge', 'uncertain', 'never_checked')
    `);

    if (rows.length === 0) {
        return { fixed: 0, errors: 0 };
    }

    if (dryRun) {
        log.info(`[Normalize] DRY-RUN: Would fix ${rows.length} non-canonical status(es)`);
        for (const row of rows) {
            const normalized = normalizeStatus(row.liveness_status);
            log.info(`  ${row.liveness_status} → ${normalized}`);
        }
        return { fixed: rows.length, errors: 0 };
    }

    let fixed = 0;
    let errors = 0;

    for (const row of rows) {
        const normalized = normalizeStatus(row.liveness_status);
        if (normalized !== row.liveness_status) {
            try {
                await query(
                    'UPDATE jobs SET liveness_status = $1 WHERE id = $2',
                    [normalized, row.id]
                );
                fixed++;
            } catch {
                errors++;
            }
        }
    }

    log.info(`[Normalize] Fixed ${fixed} status(es), ${errors} error(s)`);
    return { fixed, errors };
}

// ─── CLI Entrypoint ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const command = args[0] ?? '--help';
    const fixMode = args.includes('--fix');
    const dryRun = args.includes('--dry-run') || args.includes('--preview');
    const jsonOutput = args.includes('--json');

    switch (command) {
        case '--help':
        case '-h':
            console.log(`
Crawl-Job — Status Normalization
════════════════════════════════════

Manages canonical pipeline states for liveness_status in the jobs table.

Canonical states: live, expired, bot_challenge, uncertain, never_checked

Usage:
  npm run normalize:statuses              # Show status distribution
  npm run normalize:statuses:fix          # Fix non-canonical statuses
  npm run normalize:statuses:dry          # Preview fixes without applying
  npm run normalize:statuses -- --json    # JSON output
            `);
            break;

        case 'statuses':
        case '--statuses': {
            const dbAlive = await pingDb();
            if (!dbAlive) {
                console.log('PostgreSQL unreachable — cannot check status distribution.');
                process.exit(1);
            }

            const scan = await scanNonCanonicalStatuses();
            const distribution = await getStatusDistribution();

            if (jsonOutput) {
                console.log(JSON.stringify({ distribution, scan }, null, 2));
            } else {
                console.log(`\n\x1b[1m═══ Status Distribution ═══\x1b[0m\n`);
                for (const row of distribution) {
                    const canonical = CANONICAL_STATES.has(row.status);
                    const color = canonical ? '\x1b[32m' : '\x1b[33m';
                    console.log(`  ${color}${row.status.padEnd(20)}\x1b[0m ${row.count}`);
                }
                console.log(`\n  Total: ${scan.total} | Non-canonical: ${scan.nonCanonical}`);
                if (scan.nonCanonical > 0) {
                    console.log(`  \x1b[33mRun npm run normalize:statuses:fix to normalize\x1b[0m`);
                }
            }

            if (fixMode && scan.nonCanonical > 0) {
                await fixNonCanonicalStatuses(dryRun);
            }

            await closeDb();
            break;
        }

        default: {
            // Default: show statuses
            const dbAlive = await pingDb();
            if (!dbAlive) {
                console.log('PostgreSQL unreachable.');
                process.exit(1);
            }
            const scan = await scanNonCanonicalStatuses();
            const distribution = await getStatusDistribution();

            if (jsonOutput) {
                console.log(JSON.stringify({ distribution, scan }, null, 2));
            } else {
                console.log(`\n\x1b[1m═══ Status Distribution ═══\x1b[0m\n`);
                for (const row of distribution) {
                    const canonical = CANONICAL_STATES.has(row.status);
                    const color = canonical ? '\x1b[32m' : '\x1b[33m';
                    console.log(`  ${color}${row.status.padEnd(20)}\x1b[0m ${row.count}`);
                }
                console.log(`\n  Total: ${scan.total} | Non-canonical: ${scan.nonCanonical}`);
            }

            await closeDb();
            break;
        }
    }
}

if (isDirectExecution(import.meta.url)) {
    main().catch(err => {
        console.error('Status normalization failed:', err);
        process.exit(1);
    });
}
