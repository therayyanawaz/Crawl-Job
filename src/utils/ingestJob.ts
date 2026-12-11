import { log } from 'crawlee';
import { z } from 'zod';
import { decideIngestion } from '../domain/ingest.js';
import { isDuplicateJob, markJobAsStored } from './dedup.js';
import { isDurableOutcome, type StorableJob } from './jobStore.js';
import { persistWithRetry } from './resilientPersist.js';
import { recordFailure } from './persistenceDeadLetter.js';
import { recordJobDeduplicated, recordJobExtracted, recordJobPersistenceFailed, recordJobStored, recordStageDuration } from './metrics.js';

const JobSchema = z.object({
    url: z.string().url(),
    title: z.string().min(2),
    company: z.string().default('Unknown Company'),
    description: z.string().min(10),
    location: z.string().optional(),
    postedDate: z.string().optional(),
    jobType: z.string().optional(),
    salary: z.string().optional(),
    experience: z.string().optional(),
    seniority: z.string().optional(),
    source: z.string().optional(),
    platform: z.string().optional(),
    platformJobId: z.string().optional(),
    applyUrl: z.string().optional(),
    sourceTier: z.string().optional(),
    scrapedAt: z.string().datetime(),
    descriptionFormat: z.enum(['text', 'html']).optional(),
    remoteMode: z.enum(['onsite', 'hybrid', 'remote', 'unknown']).optional(),
    locations: z.array(z.string()).optional(),
    compensation: z.unknown().optional(),
    evidence: z.record(z.string(), z.string()).optional(),
    completeness: z.number().optional(),
});

export type JobRecord = z.infer<typeof JobSchema>;

// ─── Job Save Pipeline ────────────────────────────────────────────────────────

export type SaveOutcome = 'stored' | 'duplicate' | 'invalid' | 'failed';

export async function ingestJob(
    raw: Record<string, unknown>,
    origin: string,
    sourceTier: string,
    pushData?: (record: JobRecord) => Promise<unknown>,
    deadline?: number,
): Promise<SaveOutcome> {
    const withTimestamp = {
        ...raw,
        scrapedAt: new Date().toISOString(),
        platform: raw.platform ?? raw.source,
        sourceTier: raw.sourceTier ?? sourceTier,
    };

    let clean: JobRecord;
    try {
        clean = JobSchema.parse(withTimestamp);
    } catch (err) {
        log.debug(`[${origin}] Validation failed for "${raw.title}": ${err}`);
        return 'invalid';
    }
    const decision = decideIngestion(clean);
    if (!decision.accepted) {
        log.debug(`[${origin}] Rejected "${clean.title}": ${decision.reason}`);
        return 'invalid';
    }
    const dedupStartedAt = process.hrtime.bigint();
    const { isDuplicate, reason } = await isDuplicateJob(clean);
    recordStageDuration('dedup', Number(process.hrtime.bigint() - dedupStartedAt) / 1e6);
    if (isDuplicate) {
        recordJobDeduplicated();
        log.debug(`[${origin}] DUPLICATE (${reason}): "${clean.title}" @ "${clean.company}"`);
        return 'duplicate';
    }

    // Acknowledge only after the durable write commits; the Dataset copy is a
    // recovery path, not evidence that the row was stored in PostgreSQL.
    const persistStartedAt = process.hrtime.bigint();
    const persisted = (await persistWithRetry(clean as StorableJob, { deadline })).result;
    recordStageDuration('persist', Number(process.hrtime.bigint() - persistStartedAt) / 1e6);
    if (persisted.outcome !== 'already_present') recordJobExtracted();
    const durable = isDurableOutcome(persisted);
    if (durable) {
        if (persisted.outcome === 'inserted') recordJobStored();
        else recordJobDeduplicated();
        await markJobAsStored(clean);
    } else {
        recordJobPersistenceFailed();
        recordFailure(clean as StorableJob, persisted, process.env.CRAWL_RUN_ID ?? 'unknown');
        log.error(`[${origin}] ✗ ${persisted.outcome} persistence for "${clean.title}" @ "${clean.company}": ${persisted.reason ?? ''}`);
    }

    try {
        if (persisted.outcome !== 'already_present') await pushData?.(clean);
    } catch (err) {
        log.error(`[${origin}] pushData failed: ${err}`);
    }
    if (persisted.outcome === 'inserted') log.info(`[${origin}] ✓ Stored [${clean.source}]: "${clean.title}" @ "${clean.company}"`);
    if (!durable) return 'failed';
    return persisted.outcome === 'inserted' ? 'stored' : 'duplicate';
}
