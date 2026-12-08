/**
 * src/utils/jobStore.ts
 *
 * Persists a validated JobRecord to the PostgreSQL `crawl_job` database.
 *
 * Schema aligned with STRATEGY.md § 7 + § 8.
 *
 * Design
 * ──────
 * • Uses INSERT … ON CONFLICT (fingerprint) DO NOTHING so a vacancy already
 *   stored is recognised instead of duplicated.
 * • Writes never throw: they return a truthful PersistenceResult.
 * • The fingerprint is a SHA-256 of the source-aware identity key
 *   (platform job id > canonical URL > content), so retitled relists do not
 *   become second rows.
 */

import { createHash } from 'crypto';
import { query } from './db.js';
import type { PersistenceResult } from '../domain/outcomes.js';
import { decideIngestion } from '../domain/ingest.js';
import { identityForRecord } from '../domain/identity.js';
import { log } from 'crawlee';

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * Superset of fields that may arrive from routes.ts (headless) or
 * orchestrator.ts (HTTP/API sources). All optional fields are nullable in DB.
 */
export interface StorableJob {
    url: string;
    title: string;
    company: string;
    source?: string;
    location?: string;
    description: string;
    salary?: string;
    jobType?: string;
    experience?: string;
    seniority?: string;
    postedDate?: string;
    scrapedAt: string;
    // New fields from STRATEGY.md
    platform?: string;          // e.g. 'indeed', 'linkedin', 'naukri'
    platformJobId?: string;     // Platform's own ID
    applyUrl?: string;          // Direct application link
    sourceTier?: string;        // rss, jsearch, direct_crawl, headless, apify
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * W08 — the storage key is the source-aware identity, not a content hash.
 *
 * The old key included the title, so a relisted vacancy with a corrected title
 * became a second row. The identity prefers the platform's own id, then the
 * canonical URL, and only falls back to content when neither exists.
 */
function makeFingerprint(job: StorableJob): string {
    return createHash('sha256')
        .update(identityForRecord(job).key)
        .digest('hex');
}

// ─── Insert ─────────────────────────────────────────────────────────────────

const INSERT_SQL = `
INSERT INTO jobs
    (url, title, company, source, location, description,
     salary, job_type, experience, seniority, posted_date,
     platform, platform_job_id, apply_url, source_tier,
     fingerprint, scraped_at,
     remote_mode, locations, comp_annual_min, comp_annual_max,
     comp_currency, comp_period, comp_evidence, evidence,
     completeness, description_format)
VALUES
    ($1,  $2,    $3,      $4,     $5,       $6,
     $7,    $8,       $9,         $10,      $11,
     $12,   $13,            $14,       $15,
     $16,         $17,
     $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)
ON CONFLICT (fingerprint) DO NOTHING
RETURNING id;
`;

/** PostgreSQL error codes where retrying may succeed. */
const RETRYABLE_PG_CODES = new Set([
    '40001', // serialization_failure
    '40P01', // deadlock_detected
    '57014', // query_canceled
    '53300', // too_many_connections
    '08000', '08001', '08003', '08004', '08006', // connection exceptions
    '57P01', // admin_shutdown
]);

/** True only when the canonical row is durably present. */
export function isDurableOutcome(result: PersistenceResult): boolean {
    return result.outcome === 'inserted' || result.outcome === 'already_present';
}

export function classifyPersistenceError(err: unknown): PersistenceResult {
    const code = (err as { code?: string } | null)?.code;
    if (code && RETRYABLE_PG_CODES.has(code)) {
        return { outcome: 'retryable', reason: `PostgreSQL ${code}` };
    }
    return { outcome: 'permanent', reason: (err as Error)?.message?.slice(0, 300) ?? 'unknown write failure' };
}

/**
 * Durable write with a truthful outcome.
 *
 * - `inserted`: this call created the row.
 * - `already_present`: the unique fingerprint already existed (not a failure).
 * - `retryable` / `permanent`: the write did not commit and must be reported.
 */
export async function persistJob(job: StorableJob): Promise<PersistenceResult> {
    // W07: the storage boundary. Nothing reaches the table without passing the
    // shared contract, so every ingress path enforces the same rules.
    const decision = decideIngestion(job as unknown as Record<string, unknown>);
    if (!decision.accepted) {
        log.warning(`[DB] refused "${String((job as any)?.title ?? '(untitled)')}": ${decision.reason}`);
        return { outcome: decision.outcome, reason: decision.reason };
    }

    const fingerprint = makeFingerprint(job);

    try {
        const result = await query<{ id: number }>(INSERT_SQL, [
            job.url,
            job.title,
            job.company,
            job.source ?? job.platform ?? 'unknown',
            job.location ?? null,
            job.description,
            job.salary ?? null,
            job.jobType ?? null,
            job.experience ?? null,
            job.seniority ?? null,
            job.postedDate ?? null,
            job.platform ?? job.source ?? 'unknown',
            job.platformJobId ?? null,
            job.applyUrl ?? null,
            job.sourceTier ?? null,
            fingerprint,
            job.scrapedAt,
            decision.observation.remoteMode,
            decision.observation.locations,
            decision.observation.compensation?.annualMin ?? null,
            decision.observation.compensation?.annualMax ?? null,
            decision.observation.compensation?.currency ?? null,
            decision.observation.compensation?.period ?? null,
            decision.observation.compensation?.evidence ?? null,
            JSON.stringify(decision.observation.evidence),
            decision.observation.completeness,
            decision.observation.descriptionFormat,
        ]);

        if (result.rowCount && result.rowCount > 0) {
            return { outcome: 'inserted', jobId: result.rows[0]?.id };
        }

        // Conflict: another writer (or an earlier run) already owns this fingerprint.
        const existing = await query<{ id: number }>('SELECT id FROM jobs WHERE fingerprint = $1', [fingerprint]);
        if (existing.rows[0]) {
            return { outcome: 'already_present', jobId: existing.rows[0].id };
        }
        return { outcome: 'permanent', reason: 'conflict row could not be read back' };
    } catch (err) {
        const classified = classifyPersistenceError(err);
        log.error(`[DB] ${classified.outcome} write for "${job.title}": ${classified.reason}`);
        return classified;
    }
}

/**
 * Write a single validated job to the database.
 *
 * @returns The new row's `id` if inserted, or `null` if skipped (duplicate).
 * @deprecated Use `persistJob`, which distinguishes duplicates from failures.
 */
export async function saveJobToDb(job: StorableJob): Promise<number | null> {
    // Delegates to the boundary-enforcing path so the legacy signature cannot
    // bypass validation or report an unvalidated write as stored.
    const result = await persistJob(job);
    return typeof result.jobId === 'number' ? result.jobId : null;
}

/**
 * Returns the total number of jobs currently stored in the DB.
 */
export async function countJobsInDb(): Promise<number> {
    try {
        const { rows } = await query<{ count: string }>('SELECT COUNT(*)::text AS count FROM jobs');
        return Number(rows[0]?.count ?? 0);
    } catch {
        return -1;
    }
}
