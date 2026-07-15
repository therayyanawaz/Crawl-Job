/**
 * src/maintenance.ts
 *
 * Single CLI entry-point for all storage management operations.
 *
 * USAGE
 * ──────
 *   # Archive shards older than 7 days (from .env default):
 *   npm run archive
 *
 *   # Archive shards older than 14 days:
 *   npm run archive -- --days 14
 *
 *   # Dry-run: preview what WOULD be archived (no changes):
 *   npm run archive:preview
 *
 *   # Delete archives older than 90 days (from .env default):
 *   npm run cleanup
 *
 *   # Preview deletions only:
 *   npm run cleanup:preview
 *
 *   # Upload pending archives to cloud (if configured):
 *   npm run upload
 *
 *   # Full maintenance cycle: archive → upload → cleanup:
 *   npm run maintenance
 *
 *   # Show storage usage and archive inventory:
 *   npm run archive:status
 */

import 'dotenv/config';
import { archiveOldDatasets, listArchives } from './utils/archive.js';
import { cleanupArchives, printStorageUsage } from './utils/cleanup.js';
import { uploadAllPendingArchives } from './utils/cloudUpload.js';
import { reverifyStaleJobs, printLivenessReport } from './utils/livenessChecker.js';
import { generateMonitorReport, printMonitorReport } from './utils/reportGenerator.js';
import { reconcileAll } from './utils/reconcilePipeline.js';
import { log } from 'crawlee';

// ─── Argument Parsing ─────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const command = args[0] ?? '--help';
const dryRun = args.includes('--dry-run') || args.includes('--preview');
const daysArg = (() => {
    const i = args.indexOf('--days');
    return i !== -1 && args[i + 1] ? Number(args[i + 1]) : null;
})();

// ─── Commands ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    switch (command) {
        // ── archive ─────────────────────────────────────────────────────────
        case '--archive':
        case 'archive': {
            const days = daysArg ?? Number(process.env.ARCHIVE_AFTER_DAYS ?? 7);
            log.info(`[Maintenance] Command: archive (days=${days}, dryRun=${dryRun})`);
            await archiveOldDatasets(days, dryRun);
            break;
        }

        // ── cleanup ─────────────────────────────────────────────────────────
        case '--cleanup':
        case 'cleanup': {
            const days = daysArg ?? Number(process.env.DELETE_AFTER_DAYS ?? 90);
            log.info(`[Maintenance] Command: cleanup (days=${days}, dryRun=${dryRun})`);
            await cleanupArchives(days, dryRun);
            break;
        }

        // ── upload ──────────────────────────────────────────────────────────
        case '--upload':
        case 'upload': {
            log.info('[Maintenance] Command: upload pending archives');
            await uploadAllPendingArchives();
            break;
        }

        // ── liveness ────────────────────────────────────────────────────────
        case '--liveness':
        case 'liveness': {
            log.info(`[Maintenance] Command: liveness (dryRun=${dryRun})`);
            await reverifyStaleJobs(
                daysArg ?? 14,   // olderThanDays
                50,              // batchSize
                5,               // concurrency
                dryRun
            );
            break;
        }

        // ── liveness:report ──────────────────────────────────────────────────
        case '--liveness:report':
        case 'liveness:report': {
            await printLivenessReport();
            break;
        }

        // ── status ──────────────────────────────────────────────────────────
        case '--status':
        case 'status': {
            printStorageUsage();
            listArchives();
            break;
        }

        // ── monitor ─────────────────────────────────────────────────────
        case '--monitor':
        case 'monitor': {
            log.info('[Maintenance] Command: generate monitoring report');
            const report = await generateMonitorReport();
            const jsonOutput = args.includes('--json');
            if (jsonOutput) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                printMonitorReport(report);
            }
            break;
        }

        // ── reconcile ──────────────────────────────────────────────────────
        case '--reconcile':
        case 'reconcile': {
            const fixMode = args.includes('--fix');
            log.info(`[Maintenance] Command: reconcile (fixMode=${fixMode})`);
            const reReport = await reconcileAll(fixMode);
            const jsonOutput = args.includes('--json');
            if (jsonOutput) {
                console.log(JSON.stringify(reReport, null, 2));
            } else {
                console.log(`\n\x1b[1m═══ Reconciliation Report ═══\x1b[0m`);
                for (const check of reReport.checks) {
                    const icon = check.status === 'pass' ? '\u2713' : check.status === 'warn' ? '\u26A0' : '\u2717';
                    const color = check.status === 'pass' ? '\x1b[32m' : check.status === 'warn' ? '\x1b[33m' : '\x1b[31m';
                    console.log(`  ${color}${icon}\x1b[0m ${check.name}`);
                    console.log(`    ${check.message}`);
                }
                console.log(`\n  Passed: ${reReport.passes} | Warnings: ${reReport.warnings} | Errors: ${reReport.errors}`);
            }
            break;
        }

        // ── maintenance (full cycle) ─────────────────────────────────────────
        case '--maintenance':
        case 'maintenance': {
            const archiveDays = daysArg ?? Number(process.env.ARCHIVE_AFTER_DAYS ?? 7);
            const deleteDays = Number(process.env.DELETE_AFTER_DAYS ?? 90);
            log.info(`[Maintenance] Full maintenance cycle (dry=${dryRun})`);

            // 1. Archive old hot data → warm storage
            log.info('── Phase 1: Archive old datasets');
            const archiveResult = await archiveOldDatasets(archiveDays, dryRun);

            // 2. Upload warm archives → cold cloud storage (skipped if disabled)
            log.info('── Phase 2: Upload pending archives to cloud');
            if (!dryRun) await uploadAllPendingArchives();
            else log.info('   [dry-run] Skipping upload.');

            // 3. Clean up expired archives
            log.info('── Phase 3: Cleanup expired local archives');
            const cleanupResult = await cleanupArchives(deleteDays, dryRun);

            // 4. Final status report
            log.info('── Final storage status:');
            printStorageUsage();

            log.info(
                `[Maintenance] Complete. ` +
                `Archived ${archiveResult.archivedFiles} shards (${archiveResult.totalRecords} records). ` +
                `Deleted ${cleanupResult.deletedArchives} old archives.`
            );
            break;
        }

        // ── help / unknown ───────────────────────────────────────────────────
        default: {
            console.log(`
Crawl-Job — Storage, Liveness & Monitoring CLI
══════════════════════════════════════════════════

Storage Commands:
  archive            Archive hot data older than ARCHIVE_AFTER_DAYS (default: 7)
  cleanup            Delete cold archives older than DELETE_AFTER_DAYS (default: 90)
  upload             Upload pending archives to S3-compatible cloud storage
  status             Show storage usage and archive inventory
  maintenance        Run full cycle: archive → upload → cleanup

Liveness Commands:
  liveness           Re-verify stale jobs (removes expired, flags challenges)
  liveness:report    Show liveness distribution across stored jobs

Monitoring Commands:
  monitor            Generate comprehensive monitoring report
  monitor:json       Monitoring report as JSON
  reconcile          Verify data consistency across storage layers
  reconcile:fix      Reconcile and auto-fix discrepancies

Options:
  --days N           Override the age threshold for archive, cleanup, or liveness
  --dry-run          Preview changes without modifying any files
  --preview          Alias for --dry-run
  --json             Output in JSON format (monitor only)
  --fix              Fix discrepancies (reconcile only)

Examples:
  npm run archive                       # archive data older than .env value
  npm run archive:preview               # dry-run first
  npm run monitor                       # show health + metrics + dedup + rate limits
  npm run monitor:json                  # monitoring report as JSON
  npm run reconcile                     # verify data consistency
  npm run reconcile:fix                 # auto-fix discrepancies
  npm run maintenance                   # full cycle (archive+upload+cleanup)
  npm run liveness                       # check and remove expired jobs
  npm run liveness:report              # show liveness distribution
            `);
            break;
        }
    }
}

main().catch((err) => {
    log.error(`[Maintenance] Fatal error: ${err}`);
    process.exit(1);
});
