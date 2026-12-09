/**
 * W09 — versioned, ordered migrations.
 *
 * Each migration is immutable once shipped: it has a stable id and its SQL is
 * idempotent (`IF NOT EXISTS`). The runner records applied ids and checksums in
 * `schema_migrations`, so a fresh database and a legacy database converge and a
 * re-run is a no-op.
 */

import { createHash } from 'node:crypto';

export interface Migration {
    id: string;
    description: string;
    sql: string;
}
const CREATE_JOBS_TABLE = `
CREATE TABLE IF NOT EXISTS jobs (
    id             BIGSERIAL PRIMARY KEY,

    -- Platform identity
    platform       TEXT        NOT NULL DEFAULT 'unknown',
    platform_job_id TEXT,                                      -- Platform's own ID (dedup helper)

    -- Core identity
    url            TEXT        NOT NULL,
    apply_url      TEXT,                                        -- Direct application link
    title          TEXT        NOT NULL,
    company        TEXT        NOT NULL DEFAULT 'Unknown Company',
    source         TEXT        NOT NULL DEFAULT 'unknown',      -- Legacy: same as platform for direct crawls

    -- Human-readable details
    location       TEXT,
    description    TEXT        NOT NULL,
    salary         TEXT,
    job_type       TEXT,
    experience     TEXT,                                        -- "0-2 years", "Fresher", "2-5 years"
    seniority      TEXT,
    posted_date    TEXT,

    -- Collection metadata
    source_tier    TEXT,                                        -- rss, jsearch, direct_crawl, headless, apify

    -- Dedup fingerprint (SHA-256 hex of url+title+company)
    fingerprint    TEXT        UNIQUE,

    -- Liveness verification (set by livenessChecker.ts)
    liveness_status TEXT,                                        -- 'live', 'expired', 'bot_challenge', 'rate_limited', 'unavailable', 'uncertain', or NULL
    last_verified_at TIMESTAMPTZ,                                 -- When liveness was last checked

    -- Closure is a soft state: rows are retained for history and can be reopened
    closed_at       TIMESTAMPTZ,
    closure_reason  TEXT,

    -- Timestamps
    scraped_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const ALTER_COLUMNS = [
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS platform       TEXT DEFAULT 'unknown';`,
    // Legacy tables predate these; indexes and later migrations depend on them.
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source         TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS company        TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS url            TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS title          TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS description    TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS salary         TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS job_type       TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS seniority      TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS posted_date    TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS fingerprint    TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS platform_job_id TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS apply_url      TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS experience     TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source_tier    TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS liveness_status  TEXT;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS closed_at       TIMESTAMPTZ;`,
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS closure_reason  TEXT;`,
];

const INDEXES = [
    `CREATE INDEX IF NOT EXISTS idx_jobs_source         ON jobs(source);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_platform       ON jobs(platform);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_company        ON jobs(company);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_scraped_at     ON jobs(scraped_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_fingerprint    ON jobs(fingerprint);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_posted_date    ON jobs(posted_date DESC NULLS LAST);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_platform_date  ON jobs(platform, posted_date DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_liveness       ON jobs(liveness_status);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_last_verified  ON jobs(last_verified_at NULLS FIRST);`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_closed_at       ON jobs(closed_at);`,
    // Full-text search index on title + company
    `CREATE INDEX IF NOT EXISTS idx_jobs_fts ON jobs
     USING GIN(to_tsvector('english', coalesce(title,'') || ' ' || coalesce(company,'')));`,
];

export const MIGRATIONS: Migration[] = [
    {
        id: '0001_jobs_baseline',
        description: 'jobs table, identity columns and soft-close columns',
        sql: [CREATE_JOBS_TABLE, ...ALTER_COLUMNS].join('\n'),
    },
    {
        id: '0002_indexes',
        description: 'query indexes including full-text search',
        sql: INDEXES.join('\n'),
    },
    {
        id: '0003_observation_contract',
        description: 'observation contract columns: remote mode, structured compensation, evidence, completeness',
        sql: [
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS remote_mode   TEXT;`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS locations     TEXT[];`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS comp_annual_min NUMERIC(14, 2);`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS comp_annual_max NUMERIC(14, 2);`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS comp_currency   TEXT;`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS comp_period     TEXT;`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS comp_evidence   TEXT;`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS evidence        JSONB;`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS completeness    NUMERIC(4, 3);`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS description_format TEXT;`,
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS updated_at      TIMESTAMPTZ;`,
            `CREATE INDEX IF NOT EXISTS idx_jobs_remote_mode ON jobs(remote_mode);`,
        ].join('\n'),
    },
    {
        id: '0004_liveness_schedule',
        description: 'W36: per-row liveness re-check schedule so transient verdicts retry soon',
        sql: [
            `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS next_check_at TIMESTAMPTZ;`,
            `CREATE INDEX IF NOT EXISTS idx_jobs_next_check ON jobs(next_check_at NULLS FIRST);`,
        ].join('\n'),
    },
];

export function migrationChecksum(sql: string): string {
    return createHash('sha256').update(sql).digest('hex');
}

export interface MigrationPlan {
    pending: Migration[];
    applied: string[];
    /** Ids present in the database but absent from the code: drift, do not guess. */
    unknown: string[];
    upToDate: boolean;
}

/** Pure planning step; no database access, so it is unit-testable. */
export function planMigrations(appliedIds: Iterable<string>): MigrationPlan {
    const applied = [...appliedIds];
    const known = new Set(MIGRATIONS.map((m) => m.id));
    const appliedSet = new Set(applied);
    return {
        pending: MIGRATIONS.filter((m) => !appliedSet.has(m.id)),
        applied: applied.filter((id) => known.has(id)),
        unknown: applied.filter((id) => !known.has(id)),
        upToDate: MIGRATIONS.every((m) => appliedSet.has(m.id)),
    };
}

