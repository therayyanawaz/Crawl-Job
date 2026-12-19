/**
 * src/utils/cleanup.ts
 *
 * Deletes local archives that have passed the cold-storage retention period.
 *
 * SAFETY MODEL
 * ─────────────
 * 1. Dry-run by default in interactive mode — always logs WHAT will be deleted
 *    before deleting anything.
 * 2. Cloud-upload guard: if CLOUD_UPLOAD_ENABLED=true, cleanup refuses to
 *    delete an archive unless the manifest records a successful upload.
 * 3. Never touches the hot dataset directory — only the archives/ subtree.
 * 4. Directories that become empty after deletion are pruned automatically.
 *
 * USAGE
 * ──────
 *   import { cleanupArchives } from './utils/cleanup.js';
 *   await cleanupArchives(90);            // delete archives older than 90 days
 *   await cleanupArchives(90, true);      // dry-run preview only
 *
 * Or via CLI:
 *   npm run cleanup           # uses DELETE_AFTER_DAYS from .env
 *   npm run cleanup:preview   # dry-run, no deletions
 */

import { storageRoot } from './statePaths.js';
import * as fs from 'fs';
import * as path from 'path';
import { log } from 'crawlee';
import { buildPlan, executePlan } from './operationPlan.js';
import { manifestPathFor } from './archiveIntegrity.js';
import {
    archiveBackupDestination, archiveObjectKey, assertFileUnchanged, classifyBackupReceipt, DEFAULT_S3_REGION,
    readArchiveSeal, readStoredManifest, regularFileStat, verifyLocalArchive,
} from './archiveBackupReceipt.js';
import { validateRetentionDays } from './retention.js';
import 'dotenv/config';

export { InvalidRetentionError, validateRetentionDays } from './retention.js';

// ─── Paths ────────────────────────────────────────────────────────────────────

const STORAGE_DIR = storageRoot();
const ARCHIVES_ROOT = path.join(STORAGE_DIR, 'archives');

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CleanupCandidate {
    archivePath: string;
    manifestPath: string;
    /** Retention decision is made on the exact cutoff instant, not a rounded age. */
    modifiedAtMs: number;
    ageInDays: number;
    sizeBytes: number;
    totalRecords: number;
    archiveStat: fs.Stats;
    verifiedBackup?: { manifestStat: fs.Stats; sha256: string };
    backupIssue?: string;
}

export interface CleanupResult {
    deletedArchives: number;
    skippedByAge: number;
    skippedByUpload: number;
    freedBytes: number;
    errors: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function humanSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1_048_576).toFixed(2)} MB`;
}

/** Recursively walks the archives tree and returns all .tar.gz file paths. */
function findArchives(dir: string): string[] {
    const results: string[] = [];
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) results.push(...findArchives(full));
        else if (entry.isFile() && entry.name.endsWith('.tar.gz')) results.push(full);
    }
    return results;
}

/** Returns true if a path is an empty directory. */
function isDirEmpty(dir: string): boolean {
    try { return fs.readdirSync(dir).length === 0; }
    catch { return false; }
}

/** Removes leaf directories upward until reaching the archives root. */
function pruneEmptyParents(startDir: string): void {
    let current = startDir;
    while (current.startsWith(ARCHIVES_ROOT) && current !== ARCHIVES_ROOT) {
        if (isDirEmpty(current)) {
            fs.rmdirSync(current);
            log.debug(`[Cleanup] Removed empty dir: ${path.relative(process.cwd(), current)}`);
            current = path.dirname(current);
        } else {
            break;
        }
    }
}

// ─── Main Export ──────────────────────────────────────────────────────────────

/**
 * Deletes local archives older than `retentionDays`.
 *
 * @param retentionDays  Archives older than this are candidates for deletion.
 * @param dryRun         If true, log what would be deleted without touching disk.
 */
export async function cleanupArchives(
    retentionDays: number = Number(process.env.DELETE_AFTER_DAYS ?? 90),
    dryRun = false
): Promise<CleanupResult> {
    // Fail closed before touching the filesystem.
    retentionDays = validateRetentionDays(retentionDays, 'cleanup retention days');
    const cloudGuard = process.env.CLOUD_UPLOAD_ENABLED === 'true';
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const isPastRetention = (candidate: CleanupCandidate): boolean => candidate.modifiedAtMs < cutoffMs;

    log.info(
        `[Cleanup] Scanning archives older than ${retentionDays} day(s)` +
        (cloudGuard ? ' (cloud-upload guard ON)' : '') +
        (dryRun ? ' [DRY-RUN]' : '') +
        '…'
    );

    const allArchives = findArchives(ARCHIVES_ROOT);

    if (allArchives.length === 0) {
        log.info('[Cleanup] No archives found. Nothing to do.');
        return { deletedArchives: 0, skippedByAge: 0, skippedByUpload: 0, freedBytes: 0, errors: 0 };
    }

    // Build candidate list
    const candidates: CleanupCandidate[] = [];

    for (const archivePath of allArchives) {
        const stat = regularFileStat(archivePath, 'local archive');
        const ageInDays = (Date.now() - stat.mtimeMs) / 86_400_000;
        const manifestPath = manifestPathFor(archivePath);
        const candidate: CleanupCandidate = {
            archivePath,
            manifestPath,
            modifiedAtMs: stat.mtimeMs,
            ageInDays: Math.round(ageInDays * 10) / 10,
            sizeBytes: stat.size,
            totalRecords: 0,
            archiveStat: stat,
        };
        candidates.push(candidate);

        try {
            const manifest = readStoredManifest(manifestPath);
            if (typeof manifest.fields.totalRecords === 'number') candidate.totalRecords = manifest.fields.totalRecords;
            // Only hash archives that could otherwise be deleted.
            if (!cloudGuard || !isPastRetention(candidate)) continue;
            const seal = readArchiveSeal(manifest, stat.size);
            const destination = archiveBackupDestination(
                process.env.S3_BUCKET ?? '',
                archiveObjectKey(STORAGE_DIR, archivePath),
                process.env.S3_REGION ?? DEFAULT_S3_REGION,
                process.env.S3_ENDPOINT ?? '',
            );
            const receipt = classifyBackupReceipt(manifest, seal, destination);
            if (receipt.status !== 'verified') throw new Error(receipt.reason);
            await verifyLocalArchive(archivePath, stat, seal);
            assertFileUnchanged(manifestPath, manifest.stat, 'archive manifest');
            candidate.verifiedBackup = { manifestStat: manifest.stat, sha256: seal.sha256 };
        } catch (error) {
            // A bad or old receipt is not permission to discard the local copy.
            if (cloudGuard && isPastRetention(candidate)) {
                candidate.backupIssue = error instanceof Error ? error.message : String(error);
            }
        }
    }

    // Sort oldest first
    candidates.sort((a, b) => b.ageInDays - a.ageInDays);

    /**
     * The single retention predicate. Preview and execution both consume
     * exactly this list, so a dry run can never select a different set than a
     * real run performed at the same instant.
     */
    const isCloudEligible = (c: CleanupCandidate): boolean => !cloudGuard || c.verifiedBackup !== undefined;
    const eligible: CleanupCandidate[] = candidates.filter(
        (c) => isPastRetention(c) && isCloudEligible(c)
    );

    const result: CleanupResult = {
        deletedArchives: 0,
        skippedByAge: 0,
        skippedByUpload: 0,
        freedBytes: 0,
        errors: 0,
    };

    // Print preview table
    console.log('\n┌────────────────────────────────────────────────┬───────────┬──────────┬────────────┬─────────────┐');
    console.log('│ Archive                                        │ Age (d)   │ Size     │ Records    │ Action      │');
    console.log('├────────────────────────────────────────────────┼───────────┼──────────┼────────────┼─────────────┤');

    for (const c of candidates) {
        const relPath = path.relative(process.cwd(), c.archivePath);
        const shortName = relPath.slice(-46).padEnd(46);
        const age = String(c.ageInDays).padEnd(9);
        const size = humanSize(c.sizeBytes).padEnd(8);
        const records = String(c.totalRecords).padEnd(10);

        let action: string;

        if (!isPastRetention(c)) {
            action = 'KEEP (too new)';
            result.skippedByAge++;
        } else if (!isCloudEligible(c)) {
            action = 'SKIP (backup unverified)';
            result.skippedByUpload++;
            log.warning(`[Cleanup] Keeping ${relPath}: ${c.backupIssue}. Verify the backup before retrying cleanup.`);
        } else {
            action = dryRun ? 'WOULD DELETE' : 'DELETE';
        }

        console.log(`│ ${shortName} │ ${age} │ ${size} │ ${records} │ ${action.padEnd(11)} │`);
    }

    console.log('└────────────────────────────────────────────────┴───────────┴──────────┴────────────┴─────────────┘\n');

    // W39: the eligible list becomes one plan. Preview runs the SAME plan in
    // preview mode, so executePlan structurally cannot call the deleting
    // mutator when nothing should be deleted.
    const byPath = new Map(eligible.map((c) => [c.archivePath, c]));
    const plan = buildPlan(
        'cleanup',
        dryRun ? 'preview' : 'apply',
        cutoffMs,
        eligible.map((c) => ({
            id: path.relative(ARCHIVES_ROOT, c.archivePath).replace(/\\/g, '/'),
            path: c.archivePath,
            sizeBytes: c.sizeBytes,
            hash: c.verifiedBackup?.sha256,
        })),
    );
    log.info(`[Cleanup] Plan ${plan.hash.slice(0, 12)}: ${plan.items.length} archive(s) eligible in ${plan.mode} mode.`);

    const report = await executePlan(plan, async (item) => {
        const candidate = byPath.get(item.path!);
        if (!candidate) throw new Error(`plan item ${item.id} has no candidate`);
        if (cloudGuard) {
            if (!candidate.verifiedBackup) throw new Error('cloud backup was not verified');
            assertFileUnchanged(candidate.archivePath, candidate.archiveStat, 'local archive');
            assertFileUnchanged(candidate.manifestPath, candidate.verifiedBackup.manifestStat, 'archive manifest');
        }
        fs.unlinkSync(candidate.archivePath);
        if (fs.existsSync(candidate.manifestPath)) fs.unlinkSync(candidate.manifestPath);
        pruneEmptyParents(path.dirname(candidate.archivePath));
        log.info(
            `[Cleanup] Deleted ${path.relative(process.cwd(), candidate.archivePath)} ` +
            `(${humanSize(candidate.sizeBytes)}, ${candidate.totalRecords} records, ` +
            `${candidate.ageInDays}d old).`
        );
    });

    if (dryRun) {
        const freedBytes = eligible.reduce((s, c) => s + c.sizeBytes, 0);
        log.info(
            `[Cleanup] DRY-RUN complete. Would delete ${eligible.length} archive(s) ` +
            `freeing ${humanSize(freedBytes)}.`
        );
        return result;
    }

    for (const outcome of report.outcomes) {
        const candidate = byPath.get(plan.items.find((i) => i.id === outcome.id)?.path ?? '');
        if (outcome.status === 'applied') {
            result.deletedArchives++;
            result.freedBytes += candidate?.sizeBytes ?? 0;
        } else if (outcome.status === 'failed') {
            log.error(`[Cleanup] Failed to delete ${outcome.id}: ${outcome.error}`);
            result.errors++;
        }
    }

    log.info(
        `[Cleanup] Done. Deleted: ${result.deletedArchives} archives | ` +
        `Freed: ${humanSize(result.freedBytes)} | ` +
        `Skipped (too new): ${result.skippedByAge} | ` +
        `Skipped (backup unverified): ${result.skippedByUpload} | ` +
        `Errors: ${result.errors}.`
    );

    return result;
}

/**
 * Shows current disk usage of hot and warm storage tiers.
 * Call via: npm run archive:status
 */
export function printStorageUsage(): void {
    const DATASET_DIR = path.join(STORAGE_DIR, 'datasets', 'default');

    const dirSizeBytes = (dir: string): number => {
        if (!fs.existsSync(dir)) return 0;
        let total = 0;
        for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, f.name);
            if (f.isDirectory()) total += dirSizeBytes(full);
            else try { total += fs.statSync(full).size; } catch { /* skip */ }
        }
        return total;
    };

    const hotBytes = dirSizeBytes(DATASET_DIR);
    const archBytes = dirSizeBytes(ARCHIVES_ROOT);
    const totalBytes = hotBytes + archBytes;

    const archiveCount = findArchives(ARCHIVES_ROOT).length;

    console.log('\n  Storage Tiers');
    console.log('  ─────────────────────────────────────────');
    console.log(`  Hot  (datasets/default/):  ${humanSize(hotBytes).padEnd(10)} [live data]`);
    console.log(`  Warm (archives/):           ${humanSize(archBytes).padEnd(10)} [${archiveCount} archives]`);
    console.log(`  Total:                      ${humanSize(totalBytes)}`);
    console.log('');
}
