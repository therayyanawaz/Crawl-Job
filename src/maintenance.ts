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

import './config/env.js'; // validate configuration before any command logic
import 'dotenv/config';
import { archiveOldDatasets, listArchives, restoreArchive, verifyAllArchives } from './utils/archive.js';
import { describeStateRoots, storagePath } from './utils/statePaths.js';
import { cleanupArchives, printStorageUsage, validateRetentionDays, InvalidRetentionError } from './utils/cleanup.js';
import { uploadAllPendingArchives } from './utils/cloudUpload.js';
import { reverifyStaleJobs, printLivenessReport } from './utils/livenessChecker.js';
import { generateMonitorReport, printMonitorReport } from './utils/reportGenerator.js';
import { reconcileAll } from './utils/reconcilePipeline.js';
import * as path from 'node:path';
import { log } from 'crawlee';
import { isDirectExecution } from './utils/entrypoint.js';

// ─── Argument Parsing ─────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const command = args[0] ?? '--help';
const dryRun = args.includes('--dry-run') || args.includes('--preview');

const daysArgRaw = (() => {
    const i = args.indexOf('--days');
    return i !== -1 ? (args[i + 1] ?? '') : null;
})();

/**
 * Resolves a `--days` argument or an environment default, validating it before
 * any command runs. An invalid value must fail the command, never be coerced
 * into a destructive default.
 */
function resolveDays(label: string, envName: string, fallback: number): number {
    const raw = daysArgRaw ?? process.env[envName] ?? String(fallback);
    try {
        return validateRetentionDays(raw, label);
    } catch (err) {
        if (err instanceof InvalidRetentionError) {
            console.error(`[Maintenance] ✗ ${err.message}`);
            console.error(`[Maintenance] Refusing to continue: ${label} must be an explicit, valid value.`);
            process.exit(2);
        }
        throw err;
    }
}

/**
 * Reject flags this CLI does not understand. Silently ignoring `--dayz 30`
 * would run with the environment default instead of the value the operator
 * intended, which is how destructive windows get missed.
 */
const KNOWN_FLAGS = new Set(['--dry-run', '--preview', '--fix', '--json', '--days']);

function validateFlags(argv: string[]): void {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--days') {
            const value = argv[i + 1];
            if (value === undefined || value.startsWith('--')) {
                console.error('[Maintenance] ✗ --days needs a whole number of days');
                process.exit(2);
            }
            i++;
            continue;
        }
        if (!KNOWN_FLAGS.has(arg)) {
            console.error(`[Maintenance] ✗ Unknown flag: ${arg}`);
            console.error(`[Maintenance] Known flags: ${[...KNOWN_FLAGS].join(' ')}`);
            process.exit(2);
        }
    }
}

/** Restore has an archive operand and its own destination option. */
function restoreOperands(argv: string[]): { archivePath: string; targetDir: string } {
    let archivePath: string | undefined;
    let targetDir: string | undefined;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run' || arg === '--preview') continue;
        if (arg === '--to' || arg.startsWith('--to=')) {
            const value = arg === '--to' ? argv[++i] : arg.slice('--to='.length);
            if (targetDir !== undefined || !value || value.startsWith('-')) {
                throw new Error('--to requires exactly one nonempty restore directory');
            }
            targetDir = value;
        } else if (!arg.startsWith('-') && !archivePath && arg.endsWith('.tar.gz')) {
            archivePath = arg;
        } else {
            throw new Error('Unexpected restore argument: ' + arg);
        }
    }
    if (!archivePath) throw new Error('archive:restore requires a path ending in .tar.gz');
    return { archivePath, targetDir: targetDir ?? storagePath('datasets', 'default') };
}

// ─── Commands ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    if (command !== 'archive:restore' && command !== '--archive-restore') validateFlags(args.slice(1));

    switch (command) {
        // ── archive ─────────────────────────────────────────────────────────
        case '--archive':
        case 'archive': {
            const days = resolveDays('archive days', 'ARCHIVE_AFTER_DAYS', 7);
            log.info(`[Maintenance] Command: archive (days=${days}, dryRun=${dryRun})`);
            const archiveResult = await archiveOldDatasets(days, dryRun);
            if ((archiveResult.errors ?? 0) > 0) {
                log.error(`[Maintenance] ✗ archive finished with ${archiveResult.errors} error(s)`);
                process.exitCode = 1;
            }
            break;
        }

        // ── cleanup ─────────────────────────────────────────────────────────
        case '--cleanup':
        case 'cleanup': {
            const days = resolveDays('cleanup retention days', 'DELETE_AFTER_DAYS', 90);
            log.info(`[Maintenance] Command: cleanup (days=${days}, dryRun=${dryRun})`);
            const cleanupResult = await cleanupArchives(days, dryRun);
            if (cleanupResult.errors > 0) {
                log.error(`[Maintenance] ✗ cleanup finished with ${cleanupResult.errors} error(s)`);
                process.exitCode = 1;
            }
            break;
        }

        // ── upload ──────────────────────────────────────────────────────────
        case '--upload':
        case 'upload': {
            log.info('[Maintenance] Command: upload pending archives');
            if (dryRun) {
                log.info('   [dry-run] Skipping upload.');
                break;
            }
            const uploadResult = await uploadAllPendingArchives();
            if (uploadResult.failed > 0) process.exitCode = 1;
            break;
        }

        // ── liveness ────────────────────────────────────────────────────────
        case '--liveness':
        case 'liveness': {
            log.info(`[Maintenance] Command: liveness (dryRun=${dryRun})`);
            const livenessResult = await reverifyStaleJobs(
                resolveDays('liveness age threshold', 'LIVENESS_AFTER_DAYS', 14),
                50,              // batchSize
                5,               // concurrency
                dryRun
            );
            if (livenessResult.errors > 0) {
                log.warning(`[Maintenance] ⚠ liveness finished with ${livenessResult.errors} error(s)`);
                process.exitCode = 1;
            }
            break;
        }

        // ── liveness:report ──────────────────────────────────────────────────
        case '--liveness:report':
        case 'liveness:report': {
            await printLivenessReport();
            break;
        }

        // ── archive:verify ──────────────────────────────────────────────────
        case '--archive-verify':
        case 'archive:verify': {
            log.info('[Maintenance] Command: verify stored archives');
            const verification = await verifyAllArchives();
            if (verification.failed > 0) {
                log.error(`[Maintenance] ✗ ${verification.failed} archive(s) failed verification`);
                process.exitCode = 1;
            } else {
                log.info(`[Maintenance] ✓ ${verification.checked} archive(s) verified`);
            }
            break;
        }

        // ── archive:restore ─────────────────────────────────────────────────
        case '--archive-restore':
        case 'archive:restore': {
            let operands: ReturnType<typeof restoreOperands>;
            try {
                operands = restoreOperands(args.slice(1));
            } catch (error) {
                log.error('[Maintenance] ' + (error instanceof Error ? error.message : String(error)));
                process.exitCode = 2;
                break;
            }
            const { archivePath, targetDir: target } = operands;
            const restored = await restoreArchive(archivePath, { targetDir: target, dryRun });
            if (!restored.ok) {
                log.error(`[Maintenance] ✗ restore refused or incomplete: ${restored.refused ?? restored.problems.join('; ')}`);
                process.exitCode = 1;
                break;
            }
            if (dryRun) {
                log.info(`[Maintenance] DRY-RUN: would restore ${archivePath} into ${target}`);
            } else {
                log.info(`[Maintenance] ✓ restored ${restored.restored.length} file(s) into ${target}`);
            }
            break;
        }

        // ── status ──────────────────────────────────────────────────────────
        case '--status':
        case 'status': {
            // W41: one place that says where every piece of state lives, so a
            // half-moved storage root is visible instead of inferred.
            console.log('\n\x1b[1m═══ State roots ═══\x1b[0m');
            for (const root of describeStateRoots()) {
                console.log(`  ${root.name.padEnd(18)} ${root.path}`);
            }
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
            // --dry-run always wins over --fix: preview must never write.
            const fixMode = args.includes('--fix') && !dryRun;
            if (args.includes('--fix') && dryRun) {
                log.info('[Maintenance] --fix ignored because --dry-run was supplied.');
            }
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
            const archiveDays = resolveDays('archive days', 'ARCHIVE_AFTER_DAYS', 7);
            const deleteDays = resolveDays('cleanup retention days', 'DELETE_AFTER_DAYS', 90);
            log.info(`[Maintenance] Full maintenance cycle (dry=${dryRun})`);

            // 1. Archive old hot data → warm storage
            log.info('── Phase 1: Archive old datasets');
            const archiveResult = await archiveOldDatasets(archiveDays, dryRun);

            // 2. Upload warm archives → cold cloud storage (skipped if disabled)
            log.info('── Phase 2: Upload pending archives to cloud');
            const uploadResult = dryRun ? null : await uploadAllPendingArchives();
            if (dryRun) log.info('   [dry-run] Skipping upload.');

            // 3. Clean up expired archives only after both prerequisites succeed.
            log.info('── Phase 3: Cleanup expired local archives');
            let deletedArchives = 0;
            if (!dryRun && (archiveResult.errors ?? 0) > 0) {
                log.error('[Maintenance] ✗ Skipping cleanup: archive phase did not complete.');
                process.exitCode = 1;
            } else if ((uploadResult?.failed ?? 0) > 0) {
                log.error('[Maintenance] ✗ Skipping cleanup: cloud upload or verification did not complete.');
                process.exitCode = 1;
            } else {
                const cleanupResult = await cleanupArchives(deleteDays, dryRun);
                deletedArchives = cleanupResult.deletedArchives;
                if (cleanupResult.errors > 0) process.exitCode = 1;
            }

            // 4. Final status report
            log.info('── Final storage status:');
            printStorageUsage();

            log.info(
                `[Maintenance] Complete. ` +
                `Archived ${archiveResult.archivedFiles} shards (${archiveResult.totalRecords} records). ` +
                `Deleted ${deletedArchives} old archives.`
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

export { main as maintenanceMain };

if (isDirectExecution(import.meta.url)) {
    main().catch((err) => {
        log.error(`[Maintenance] Fatal error: ${err}`);
        process.exit(1);
    });
}
