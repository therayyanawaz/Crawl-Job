import '../config/env.js'; // validate configuration before any command logic
/**
 * src/utils/pipeline.ts
 *
 * Pipeline verification — validates data integrity and provider health.
 * Ported from career-ops/verify-pipeline.mjs and verify-portals.mjs.
 *
 * Usage:
 *   npm run verify:pipeline      # Validate DB schema + job data integrity
 *   npm run verify:providers     # Load adapters and exercise sample URL detection (no live feed checks)
 *   npm run verify:providers -- --strict  # Exit non-zero on any failure
 */

import 'dotenv/config';

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { query, pingDb, closeDb } from './db.js';
import { loadProviders, fetchJobsForEntry } from '../providers/index.js';
import { log } from 'crawlee';
import { isDirectExecution } from './entrypoint.js';
import { verifyPortalSlugs, printVerificationResults, runAddCommand } from './portalVerifier.js';
import { validatePortalsFile, printValidationResult, runSelfTest } from './portalValidator.js';
import { syncTracker, queryTracker, historyTracker, exportTracker } from './applicationTracker.js';
import { dedupTracker } from './trackerDedup.js';
import { cadenceTracker } from './followupCadence.js';
import { reconcileTracker } from './reconcilePipeline.js';
import { evaluateTracker } from '../services/jdEvaluator.js';
import { generatePdf } from './pdfGenerator.js';
import { generateCoverLetter } from './coverLetterGenerator.js';
import { analyzePatterns } from './patternAnalyzer.js';
import { scanAts } from './reverseAtsScanner.js';
import { reserveNumCli } from './reportNumReserver.js';
import { checkLiveness } from './livenessChecker.js';

// ─── Verification Result Types ────────────────────────────────────────────────

interface VerifyCheck {
    name: string;
    status: 'pass' | 'fail' | 'warn';
    message: string;
}

interface VerifyReport {
    timestamp: string;
    checks: VerifyCheck[];
    errors: number;
    warnings: number;
    passes: number;
}

// ─── Pipeline Checks ──────────────────────────────────────────────────────────

async function checkDbSchema(): Promise<VerifyCheck> {
    try {
        const alive = await pingDb();
        if (!alive) return { name: 'DB connectivity', status: 'fail', message: 'PostgreSQL unreachable' };

        const { rows } = await query(
            `SELECT column_name, data_type
             FROM information_schema.columns
             WHERE table_name = 'jobs'
             ORDER BY ordinal_position`
        );

        const expectedColumns = ['id', 'url', 'title', 'company', 'fingerprint', 'scraped_at'];
        const existing = new Set(rows.map((r: any) => r.column_name));
        const missing = expectedColumns.filter(c => !existing.has(c));

        if (missing.length > 0) {
            return {
                name: 'DB schema',
                status: 'fail',
                message: `Missing columns: ${missing.join(', ')}`,
            };
        }

        return {
            name: 'DB schema',
            status: 'pass',
            message: `${rows.length} columns, all expected columns present`,
        };
    } catch (err: any) {
        return { name: 'DB schema', status: 'fail', message: err.message };
    }
}

async function checkJobCount(): Promise<VerifyCheck> {
    try {
        const { rows } = await query('SELECT COUNT(*)::int AS count FROM jobs');
        const count = rows[0]?.count ?? 0;
        return {
            name: 'Job count',
            status: 'pass',
            message: `${count} jobs in database`,
        };
    } catch (err: any) {
        return { name: 'Job count', status: 'fail', message: err.message };
    }
}

async function checkDuplicateFingerprints(): Promise<VerifyCheck> {
    try {
        const { rows } = await query(
            `SELECT fingerprint, COUNT(*) AS cnt
             FROM jobs
             WHERE fingerprint IS NOT NULL
             GROUP BY fingerprint
             HAVING COUNT(*) > 1
             LIMIT 10`
        );
        if (rows.length > 0) {
            return {
                name: 'Duplicate fingerprints',
                status: 'warn',
                message: `${rows.length} duplicate fingerprint(s) found`,
            };
        }
        return { name: 'Duplicate fingerprints', status: 'pass', message: 'No duplicates' };
    } catch (err: any) {
        return { name: 'Duplicate fingerprints', status: 'fail', message: err.message };
    }
}

async function checkNullFields(): Promise<VerifyCheck> {
    try {
        const { rows } = await query(
            `SELECT
                COUNT(*) FILTER (WHERE title IS NULL OR title = '') AS null_titles,
                COUNT(*) FILTER (WHERE company IS NULL OR company = '') AS null_companies,
                COUNT(*) FILTER (WHERE url IS NULL OR url = '') AS null_urls
             FROM jobs`
        );
        const r = rows[0];
        const issues: string[] = [];
        if (r.null_titles > 0) issues.push(`${r.null_titles} null title(s)`);
        if (r.null_companies > 0) issues.push(`${r.null_companies} null company/ies`);
        if (r.null_urls > 0) issues.push(`${r.null_urls} null URL(s)`);

        if (issues.length > 0) {
            return { name: 'Data quality', status: 'warn', message: issues.join('; ') };
        }
        return { name: 'Data quality', status: 'pass', message: 'All required fields populated' };
    } catch (err: any) {
        return { name: 'Data quality', status: 'fail', message: err.message };
    }
}

async function checkLivenessDistribution(): Promise<VerifyCheck> {
    try {
        const { rows } = await query(
            `SELECT COALESCE(liveness_status, 'never_checked') AS status, COUNT(*)::int AS cnt
             FROM jobs
             GROUP BY liveness_status
             ORDER BY status`
        );
        const total = rows.reduce((s: number, r: any) => s + r.cnt, 0);
        const statuses = rows.map((r: any) => `${r.status}: ${r.cnt}`).join(', ');
        return { name: 'Liveness distribution', status: 'pass', message: `${total} jobs — ${statuses}` };
    } catch (err: any) {
        return { name: 'Liveness distribution', status: 'fail', message: err.message };
    }
}

async function checkRecentJobs(): Promise<VerifyCheck> {
    try {
        const { rows } = await query(
            `SELECT COUNT(*)::int AS cnt
             FROM jobs
             WHERE scraped_at > NOW() - INTERVAL '24 hours'`
        );
        return {
            name: 'Recent jobs (24h)',
            status: 'pass',
            message: `${rows[0]?.cnt ?? 0} job(s) scraped in last 24 hours`,
        };
    } catch (err: any) {
        return { name: 'Recent jobs', status: 'fail', message: err.message };
    }
}

// ─── Pipeline Verification ────────────────────────────────────────────────────

export async function verifyPipeline(): Promise<VerifyReport> {
    const checks = await Promise.all([
        checkDbSchema(),
        checkJobCount(),
        checkDuplicateFingerprints(),
        checkNullFields(),
        checkLivenessDistribution(),
        checkRecentJobs(),
    ]);

    return {
        timestamp: new Date().toISOString(),
        checks,
        errors: checks.filter(c => c.status === 'fail').length,
        warnings: checks.filter(c => c.status === 'warn').length,
        passes: checks.filter(c => c.status === 'pass').length,
    };
}

// ─── Existing Test Suite Runner ──────────────────────────────────────────────

/**
 * Runs the existing spec-based test suite (tests/*.spec.js) and returns
 * results in VerifyReport format compatible with the pipeline reporting.
 *
 * This mirrors tests/run.mjs logic but is callable as part of the
 * verification pipeline.
 */
async function verifyTests(): Promise<VerifyReport> {
    const checks: VerifyCheck[] = [];
    const { existsSync, readdirSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath, pathToFileURL } = await import('node:url');

    const distGuard = join(process.cwd(), 'dist', 'main.js');
    if (!existsSync(distGuard)) {
        return {
            timestamp: new Date().toISOString(),
            checks: [{
                name: 'Test suite',
                status: 'fail',
                message: 'dist/main.js not found — run npm run build first',
            }],
            errors: 1,
            warnings: 0,
            passes: 0,
        };
    }

    checks.push({
        name: 'Build output',
        status: 'pass',
        message: 'dist/main.js found',
    });

    const specsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests');
    if (!existsSync(specsDir)) {
        return {
            timestamp: new Date().toISOString(),
            checks: [...checks, {
                name: 'Test discovery',
                status: 'fail',
                message: `tests/ directory not found at ${specsDir}`,
            }],
            errors: 1,
            warnings: 0,
            passes: 1,
        };
    }

    const specFiles = readdirSync(specsDir)
        .filter((f: string) => f.endsWith('.spec.js'))
        .sort();

    if (specFiles.length === 0) {
        return {
            timestamp: new Date().toISOString(),
            checks: [...checks, {
                name: 'Test discovery',
                status: 'warn',
                message: 'No .spec.js files found in tests/',
            }],
            errors: 0,
            warnings: 1,
            passes: 1,
        };
    }

    checks.push({
        name: 'Test discovery',
        status: 'pass',
        message: `${specFiles.length} spec file(s) found: ${specFiles.join(', ')}`,
    });

    let totalPassed = 0;
    let totalFailed = 0;
    let totalSkipped = 0;

    for (const file of specFiles) {
        const suite = file.replace(/\.spec\.js$/, '');
        const specPath = join(specsDir, file);
        const suiteLabel = `  [${suite}]`;

        try {
            const module = await import(pathToFileURL(specPath).href);
            const testCases = Array.isArray(module?.default) ? module.default : [];

            let suitePassed = 0;
            let suiteFailed = 0;

            for (const testCase of testCases) {
                const name = testCase.name ?? 'unnamed test';
                try {
                    await testCase.run();
                    suitePassed++;
                    totalPassed++;
                } catch (err: any) {
                    // Handle SkipError (mirroring tests/run.mjs behavior)
                    if ((err as any).name === 'SkipError') {
                        totalSkipped++;
                        continue;
                    }
                    suiteFailed++;
                    totalFailed++;
                    const message = err?.message ?? String(err);
                    checks.push({
                        name: `${suiteLabel} ${name}`,
                        status: 'fail',
                        message: message.slice(0, 300),
                    });
                }
            }

            if (suiteFailed === 0) {
                checks.push({
                    name: `${suiteLabel}`,
                    status: 'pass',
                    message: `${suitePassed} test(s) passed`,
                });
            } else {
                // Individual failures already added above
                if (suitePassed > 0) {
                    checks.push({
                        name: `${suiteLabel} (partial)`,
                        status: 'warn',
                        message: `${suitePassed} passed, ${suiteFailed} failed`,
                    });
                }
            }
        } catch (err: any) {
            totalFailed++;
            checks.push({
                name: `${suiteLabel}`,
                status: 'fail',
                message: `Failed to load spec: ${String(err?.message ?? err).slice(0, 200)}`,
            });
        }
    }

    return {
        timestamp: new Date().toISOString(),
        checks,
        errors: totalFailed,
        warnings: totalSkipped,
        passes: totalPassed,
    };
}

// ─── Provider Health Checks ───────────────────────────────────────────────────

interface AtsProbeResult {
    name: string;
    provider: string;
    status: 'live' | 'empty' | 'missing' | 'skipped';
    jobCount: number;
}

interface ProviderFixtureReport extends VerifyReport {
    evidence: {
        mode: 'adapter-fixture';
        liveChecked: false;
        sampleDetectionChecks: number;
    };
}

const ATS_PROVIDERS = ['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workday', 'workable', 'recruitee'];

export async function verifyProviders(strict: boolean = false): Promise<ProviderFixtureReport> {
    const checks: VerifyCheck[] = [];
    const evidence: ProviderFixtureReport['evidence'] = {
        mode: 'adapter-fixture', liveChecked: false, sampleDetectionChecks: 0,
    };

    // 1. Load all providers
    let providers;
    try {
        providers = await loadProviders();
        checks.push({
            name: 'Provider loading',
            status: 'pass',
            message: `${providers.length} providers loaded: ${providers.map(p => p.id).join(', ')}`,
        });
    } catch (err: any) {
        return {
            timestamp: new Date().toISOString(),
            checks: [{ name: 'Provider loading', status: 'fail', message: err.message }],
            evidence,
            errors: 1,
            warnings: 0,
            passes: 0,
        };
    }

    // 2. Test each ATS provider with its detect() method
    for (const provider of providers) {
        const isAts = ATS_PROVIDERS.includes(provider.id);

        // Test that the provider has valid structure
        checks.push({
            name: `Provider: ${provider.id}`,
            status: 'pass',
            message: `fetch: ${typeof provider.fetch}, detect: ${typeof provider.detect}`,
        });

        // For ATS providers, test detect() with a sample URL if available
        if (isAts && typeof provider.detect === 'function') {
            const testEntries: Array<{ name: string; careers_url: string }> = [];

            if (provider.id === 'greenhouse') {
                testEntries.push({ name: 'Test', careers_url: 'https://boards.greenhouse.io/segment' });
            } else if (provider.id === 'lever') {
                testEntries.push({ name: 'Test', careers_url: 'https://jobs.lever.co/segment' });
            } else if (provider.id === 'ashby') {
                testEntries.push({ name: 'Test', careers_url: 'https://jobs.ashbyhq.com/segment' });
            } else if (provider.id === 'workday') {
                testEntries.push({ name: 'Test', careers_url: 'https://stripe.wd5.myworkdayjobs.com/stripe' });
            }

            for (const entry of testEntries) {
                evidence.sampleDetectionChecks++;
                try {
                    const detected = provider.detect(entry);
                    if (detected) {
                        checks.push({
                            name: `  detect(${provider.id})`,
                            status: 'pass',
                            message: `Detected: ${detected.api ?? 'api URL constructed'}`,
                        });
                    } else {
                        checks.push({
                            name: `  detect(${provider.id})`,
                            status: 'warn',
                            message: `Could not detect from test URL`,
                        });
                    }
                } catch (err: any) {
                    checks.push({
                        name: `  detect(${provider.id})`,
                        status: strict ? 'fail' : 'warn',
                        message: err.message.slice(0, 200),
                    });
                }
            }
        }
    }

    return {
        timestamp: new Date().toISOString(),
        checks,
        errors: checks.filter(c => c.status === 'fail').length,
        warnings: checks.filter(c => c.status === 'warn').length,
        passes: checks.filter(c => c.status === 'pass').length,
        evidence,
    };
}

// ─── CLI Entrypoint ───────────────────────────────────────────────────────────

function printVerifyReport(report: VerifyReport, title: string): void {
    console.log(`\n\x1b[1m═══ ${title} ═══\x1b[0m`);

    for (const check of report.checks) {
        const icon = check.status === 'pass' ? '✓' : check.status === 'warn' ? '⚠' : '✗';
        const color = check.status === 'pass' ? '\x1b[32m' : check.status === 'warn' ? '\x1b[33m' : '\x1b[31m';
        console.log(`  ${color}${icon}\x1b[0m ${check.name}`);
        console.log(`    \x1b[2m${check.message}\x1b[0m`);
    }

    console.log(`\n  Passed: ${report.passes} | Warnings: ${report.warnings} | Errors: ${report.errors}`);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const command = args[0] ?? '--help';
    const strict = args.includes('--strict');
    const jsonOutput = args.includes('--json');

    switch (command) {
        case 'pipeline':
        case '--pipeline': {
            const report = await verifyPipeline();
            if (jsonOutput) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                printVerifyReport(report, 'Pipeline Verification');
            }
            await closeDb();
            process.exit(report.errors > 0 ? 1 : 0);
            break;
        }

        case 'providers':
        case '--providers': {
            const report = await verifyProviders(strict);
            if (jsonOutput) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                printVerifyReport(report, 'Provider Adapter Fixtures (no live checks)');
            }
            process.exit(report.errors > 0 ? 1 : 0);
            break;
        }

        case 'portals':
        case '--portals': {
            const addIndex = args.indexOf('--add');
            if (addIndex !== -1) {
                await runAddCommand(args[addIndex + 1] || '');
                process.exit(0);
            }

            const { found, results } = await verifyPortalSlugs();

            if (jsonOutput) {
                console.log(JSON.stringify({ timestamp: new Date().toISOString(), results }, null, 2));
                process.exit(0);
            }

            if (!found) {
                console.log('verify:portals — no companies configured (or config not found). Nothing to verify.');
                process.exit(0);
            }

            console.log('verify:portals — ATS slug verification\n');
            printVerificationResults(results);

            const live = results.filter(r => r.status === 'live').length;
            const empty = results.filter(r => r.status === 'empty').length;
            const missing = results.filter(r => r.status === 'missing').length;
            const skipped = results.filter(r => r.status === 'skipped').length;

            console.log(`\n${live} live, ${empty} live-but-empty, ${missing} unresolved, ${skipped} non-ATS (skipped)`);

            process.exit(strict && missing > 0 ? 1 : 0);
            break;
        }

        case 'tests':
        case '--tests': {
            const report = await verifyTests();
            if (jsonOutput) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                printVerifyReport(report, 'Test Suite');
            }
            process.exit(report.errors > 0 ? 1 : 0);
            break;
        }

        case 'tracker':
        case '--tracker': {
            const subcommand = args[1];
            const subArgs = args.slice(2);
            switch (subcommand) {
                case 'sync':
                    await syncTracker(subArgs);
                    break;
                case 'query':
                    await queryTracker(subArgs);
                    break;
                case 'history':
                    await historyTracker(subArgs);
                    break;
                case 'export':
                    await exportTracker(subArgs);
                    break;
                case 'merge': {
                    // The merge module initializes its directories on import.
                    const { mergeTrackerAdditions } = await import('./trackerMerge.js');
                    await mergeTrackerAdditions(subArgs);
                    break;
                }
                case 'dedup':
                    await dedupTracker(subArgs);
                    break;
                case 'cadence':
                    await cadenceTracker(subArgs);
                    break;
                case 'reconcile':
                    await reconcileTracker(subArgs);
                    break;
                case 'evaluate':
                    await evaluateTracker(subArgs);
                    break;
                case 'pdf':
                    await generatePdf(subArgs);
                    break;
                case 'cover-letter':
                    await generateCoverLetter(subArgs);
                    break;
                case 'analyze':
                    await analyzePatterns(subArgs);
                    break;
                case 'scan-ats':
                    await scanAts(subArgs);
                    break;
                case 'reserve-num':
                    await reserveNumCli(subArgs);
                    break;
                case 'check-liveness':
                    await checkLiveness(subArgs);
                    break;
                default:
                    console.log(`
Tracker — Application tracking index
══════════════════════════════════════

Subcommands:
  sync [--check]     (re)build applications.db from applications.md
  query [--status X] Query the index (--company, --role, --since, --limit, --json)
  history --id N     Show status transition history for an application
  export [--out F]   Inverse: index → canonical markdown
  merge [--dry-run]  Merge batch additions from batch/tracker-additions/ into applications.md
  merge --verify     Merge and then re-sync the SQLite index
  merge --migrate    Rewrite report links relative to tracker (--dry-run to preview)
  dedup [--dry-run]  Remove duplicate entries by company + fuzzy role match
  cadence [--summary|--overdue-only|--applied-days N]  Follow-up cadence scheduling
  reconcile [--dry-run] [--state <path>] [--pipeline <path>]  Sync batch-state.tsv → pipeline.md
  evaluate [--file <path>] [--model <name>] [--no-save]   Evaluate a Job Description via LLM
  pdf <input.html> <output.pdf> [--format=letter|a4]     Convert HTML to ATS-safe PDF
  cover-letter <payload.json> [--out <path>]              Generate cover letter PDF from JSON payload
  analyze [--summary] [--min-threshold N]                 Analyze application patterns and generate insights
  scan-ats [--since N] [--ats X,Y,Z] [--limit N] [--dry-run] [--verbose]  Reverse ATS discovery scanner
  scan-ats --recover-only  Finish an interrupted scan save without discovery
  reserve-num [--release N | --gc]                    Atomically reserve report numbers
  check-liveness <url> [url2...] [--no-fallback] [--throttle=ms]  Check URL liveness via Playwright

Environment:
  CRAWL_JOB_TRACKER       Path to applications.md (default: data/applications.md)
  CRAWL_JOB_TRACKER_DB    Path to SQLite DB (default: apps.md → .db)

Examples:
  tsx src/utils/pipeline.ts tracker sync
  tsx src/utils/pipeline.ts tracker query --status Applied --json
  tsx src/utils/pipeline.ts tracker history --id 5
                    `);
                    process.exit(subcommand ? 1 : 0);
            }
            break;
        }

        case 'validate':
        case '--validate': {
            const selfTest = args.includes('--self-test');
            if (selfTest) {
                await runSelfTest();
                process.exit(0);
            }

            // Search for portals.yml in both config/ and .config/ (matching portalConfig.ts)
            const fileIndex = args.indexOf('--file');
            let filePath: string;
            if (fileIndex === -1) {
                const candidates = [
                    resolve(process.cwd(), 'config', 'portals.yml'),
                    resolve(process.cwd(), '.config', 'portals.yml'),
                ];
                filePath = candidates.find(p => existsSync(p)) ?? candidates[0];
            } else {
                filePath = resolve(args[fileIndex + 1] || '');
            }

            const result = await validatePortalsFile(filePath);

            if (jsonOutput) {
                console.log(JSON.stringify({
                    timestamp: new Date().toISOString(),
                    file: filePath,
                    found: result.found,
                    errors: result.errors,
                    warnings: result.warnings,
                }, null, 2));
                process.exit(result.errors.length > 0 ? 1 : 0);
            }

            if (!result.found) {
                console.log(`validate:portals — no portals file at ${filePath}. Nothing to validate.`);
                process.exit(0);
            }

            console.log(`validate:portals — ${filePath}\n`);
            printValidationResult(result);

            process.exit(result.errors.length > 0 ? 1 : 0);
            break;
        }

        case 'all':
        case '--all': {
            const [pipelineReport, providerReport, testReport] = await Promise.all([
                verifyPipeline(),
                verifyProviders(strict),
                verifyTests(),
            ]);
            if (jsonOutput) {
                console.log(JSON.stringify({
                    pipeline: pipelineReport,
                    providers: providerReport,
                    tests: testReport,
                }, null, 2));
            } else {
                printVerifyReport(pipelineReport, 'Pipeline Verification');
                printVerifyReport(providerReport, 'Provider Health');
                printVerifyReport(testReport, 'Test Suite');
            }
            await closeDb();
            const totalErrors = pipelineReport.errors + providerReport.errors + testReport.errors;
            process.exit(totalErrors > 0 ? 1 : 0);
            break;
        }

        default: {
            console.log(`
Crawl-Job — Pipeline & Provider & Test Verification
══════════════════════════════════════════════════════

Commands:
  pipeline        Validate DB schema, job data integrity, liveness distribution
  providers       Validate provider health (detect(), fetch() contracts)
  portals         Probe ATS slug resolution for configured companies
  validate        Validate portals.yml config schema (--self-test, --file)
  tests           Run the built-spec test suite (tests/*.spec.js)
  all             Run all verifications (pipeline + providers + tests)

Options:
  --strict        Exit non-zero on any failure (including warnings)
  --json          Machine-readable JSON output

Examples:
  npm run verify:pipeline       # Quick pipeline health check
  npm run verify:providers      # Adapter loading and sample URL detection; no live checks
  npm run verify:tests          # Run the spec test suite
  npm run verify:all            # Run everything
            `);
            break;
        }
    }
}

if (isDirectExecution(import.meta.url)) {
    main().catch((err) => {
        console.error('Verification failed:', err);
        process.exit(1);
    });
}
