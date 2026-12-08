/**
 * The single environment bootstrap.
 *
 * Import this before any module that reads configuration. It loads `.env`
 * (never overriding a real environment variable), applies the documented DB
 * aliases once, validates the whole environment and stops the process with a
 * readable report when something is wrong.
 */

import 'dotenv/config';
import { ZodError } from 'zod';
import { envSchema, type Env } from './envSchema.js';

/**
 * Legacy aliases. A real `PG*` variable always wins over the alias; the alias
 * is only consulted when the canonical name is absent or empty.
 */
const DB_ALIASES: ReadonlyArray<readonly [keyof NodeJS.ProcessEnv, keyof NodeJS.ProcessEnv]> = [
    ['PGHOST', 'DB_HOST'],
    ['PGPORT', 'DB_PORT'],
    ['PGUSER', 'DB_USER'],
    ['PGPASSWORD', 'DB_PASSWORD'],
    ['PGDATABASE', 'DB_NAME'],
];

export function applyDbAliases(raw: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = { ...raw };
    for (const [canonical, alias] of DB_ALIASES) {
        if ((!next[canonical] || next[canonical] === '') && next[alias]) {
            next[canonical] = next[alias];
        }
    }
    return next;
}

function formatIssues(err: ZodError): string {
    return err.issues
        .map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('\n');
}

let env: Env;
try {
    env = envSchema.parse(applyDbAliases(process.env));
} catch (err) {
    if (err instanceof ZodError) {
        console.error('Invalid environment variables:\n' + formatIssues(err));
        console.error('\nRun `npm run config` to inspect the effective (redacted) configuration.');
        process.exit(2);
    }
    throw err;
}

/**
 * Effective configuration with every secret replaced. Safe to print in a
 * terminal, a CI log or an issue.
 */
export function describeEnv(source: Env = env): Record<string, string | number | boolean | null> {
    const SECRET = /(KEY|SECRET|PASSWORD|COOKIE|TOKEN|WEBHOOK|DATABASE_URL|PROXY_URLS|EMAIL)/i;
    const out: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue;
        if (SECRET.test(key)) {
            out[key] = value === '' || value === null ? '' : '<set>';
            continue;
        }
        out[key] = value as string | number | boolean | null;
    }
    return out;
}

export { env };
export type { Env };
