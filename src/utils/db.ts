/**
 * src/utils/db.ts
 *
 * Singleton PostgreSQL connection pool for the crawl-job.
 *
 * All database access in the project goes through `query()` or the exported
 * `pool` object.  The pool is lazy — it does NOT connect until the first
 * query is made, so importing this module never blocks startup.
 *
 * Connection settings are read from environment variables at module load time:
 *   PGHOST      – default: localhost
 *   PGPORT      – default: 5432
 *   PGUSER      – required
 *   PGPASSWORD  – required
 *   PGDATABASE  – default: crawl_job
 *   PGSSL       – "true" to enable TLS (needed for managed DBs like Supabase, RDS)
 *
 * You can also set DATABASE_URL as a full connection string, which takes
 * priority over the individual variables.
 */

import pkg from 'pg';
const { Pool } = pkg;

// ─── Build connection config ────────────────────────────────────────────────

const connectionString = process.env.DATABASE_URL;

/**
 * TLS for PostgreSQL.
 *
 * Peer verification is ON by default. Turning it off requires the explicit,
 * documented `PGSSL_INSECURE=true` opt-out (some self-signed managed instances),
 * which logs a warning every time the pool is constructed. Neither `sslmode=require`
 * nor `PGSSL=true` silently disables certificate checks.
 */
export function buildPgSsl(
    pgsslEnabled: boolean,
    insecure: boolean
): false | { rejectUnauthorized: boolean } {
    if (!pgsslEnabled) return false;
    return { rejectUnauthorized: !insecure };
}

const sslWanted = process.env.PGSSL === 'true'
    || Boolean(connectionString && /[?&]sslmode=(require|verify-ca|verify-full)/.test(connectionString));
const sslInsecure = process.env.PGSSL_INSECURE === 'true';

if (sslWanted && sslInsecure) {
    console.warn(
        '[DB] ⚠  PGSSL_INSECURE=true disables PostgreSQL TLS peer verification. ' +
        'Use it only for a trusted, self-signed server.'
    );
}

const ssl = buildPgSsl(sslWanted, sslInsecure);

/** Reads a positive integer pool setting, falling back on invalid input. */
function positiveInt(raw: string | undefined, fallback: number): number {
    const value = raw === undefined ? NaN : Number(raw);
    return Number.isInteger(value) && value > 0 ? value : fallback;
}

const poolConfig: ConstructorParameters<typeof Pool>[0] = connectionString
    ? {
        connectionString,
        ssl: ssl || undefined,
        max: positiveInt(process.env.PG_POOL_MAX, 10),
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
    }
    : {
        host: process.env.PGHOST ?? 'localhost',
        port: positiveInt(process.env.PGPORT, 5432),
        user: process.env.PGUSER,
        password: process.env.PGPASSWORD,
        database: process.env.PGDATABASE ?? 'crawl_job',
        ssl: ssl || undefined,
        max: positiveInt(process.env.PG_POOL_MAX, 10),
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
    };

// ─── Singleton pool ─────────────────────────────────────────────────────────

export const pool = new Pool(poolConfig);

/** A session scoped lock must not borrow the last slot from the persistence pool. */
export function createLockClient(): pkg.Client {
    return new pkg.Client(poolConfig);
}

// Propagate unexpected pool errors to stderr instead of crashing the process
pool.on('error', (err) => {
    console.error('[DB] Unexpected pool error:', err.message);
});

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Execute a parameterised SQL query and return its result.
 *
 * @example
 *   const { rows } = await query('SELECT * FROM jobs WHERE source = $1', ['indeed']);
 */
export async function query<T extends pkg.QueryResultRow = pkg.QueryResultRow>(
    sql: string,
    values?: unknown[]
): Promise<pkg.QueryResult<T>> {
    return pool.query<T>(sql, values as any[]);
}

/**
 * Gracefully close the pool during process shutdown.
 * Call this in your cleanup / finally block.
 */
export async function closeDb(): Promise<void> {
    await pool.end();
}

/**
 * Quick connectivity smoke-test.
 * Returns true if the DB is reachable, false otherwise.
 */
export async function pingDb(): Promise<boolean> {
    try {
        await query('SELECT 1');
        return true;
    } catch {
        return false;
    }
}
