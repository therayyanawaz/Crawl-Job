import '../config/env.js'; // validate configuration before any command logic
/**
 * src/utils/doctor.ts
 *
 * Setup validation — checks prerequisites and reports a checklist.
 * Ported from career-ops/doctor.mjs.
 *
 * Usage:
 *   npm run doctor              # Human-readable checklist
 *   npm run doctor -- --strict  # Include ATS slug validation
 *   npm run doctor -- --json    # Machine-readable JSON output
 */

import { readFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { isDirectExecution } from './entrypoint.js';
import { redactText } from './redact.js';

interface DoctorCheck {
    name: string;
    status: 'pass' | 'fail' | 'warn';
    message: string;
}

interface DoctorReport {
    timestamp: string;
    nodeVersion: string;
    checks: DoctorCheck[];
    errors: number;
    warnings: number;
    passes: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function check(name: string, passed: boolean, message: string, isWarn = false): DoctorCheck {
    return {
        name,
        status: passed ? 'pass' : isWarn ? 'warn' : 'fail',
        message,
    };
}

function c(status: string, text: string): string {
    // No chalk dependency — use ANSI escape codes directly
    const codes: Record<string, string> = {
        pass: '\x1b[32m',   // green
        fail: '\x1b[31m',   // red
        warn: '\x1b[33m',   // yellow
        dim: '\x1b[2m',
        reset: '\x1b[0m',
        bold: '\x1b[1m',
    };
    return `${codes[status] ?? ''}${text}${codes.reset ?? ''}`;
}

// ─── Checks ───────────────────────────────────────────────────────────────────

async function runChecks(strict: boolean): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const projectRoot = process.cwd();

    // 1. Node.js version
    const nodeVersion = process.version;
    const major = parseInt(nodeVersion.slice(1).split('.')[0], 10);
    checks.push(check('Node.js version', major >= 18,
        `${nodeVersion} (${major >= 18 ? 'OK ≥18' : 'FAIL <18 — upgrade required'})`));

    // 2. node_modules
    checks.push(check('node_modules', existsSync(resolve(projectRoot, 'node_modules')),
        existsSync(resolve(projectRoot, 'node_modules'))
            ? 'Dependencies installed'
            : 'Run npm install first'));

    // 3. Playwright browsers
    try {
        const browser = await chromium.launch({ headless: true });
        await browser.close();
        checks.push(check('Playwright browsers', true, 'Chromium launches OK'));
    } catch {
        checks.push(check('Playwright browsers', false,
            'npx playwright install chromium'));
    }

    // 4. Required config files
    const requiredFiles = [
        { path: '.env', name: '.env configuration' },
        { path: 'src/config/env.ts', name: 'Environment schema (env.ts)' },
    ];
    for (const file of requiredFiles) {
        const exists = existsSync(resolve(projectRoot, file.path));
        checks.push(check(file.name, exists,
            exists ? `Found ${file.path}` : `Missing: ${file.path}`));
    }

    // 5. Directory readiness
    const requiredDirs = [
        { path: 'storage/datasets', name: 'Crawlee datasets directory' },
    ];
    for (const dir of requiredDirs) {
        if (!existsSync(resolve(projectRoot, dir.path))) {
            try {
                mkdirSync(resolve(projectRoot, dir.path), { recursive: true });
                checks.push(check(dir.name, true, `Created ${dir.path}`));
            } catch {
                checks.push(check(dir.name, false,
                    `Cannot create ${dir.path}`));
            }
        } else {
            checks.push(check(dir.name, true, `${dir.path} ready`));
        }
    }

    // 6. TypeScript compilation
    try {
        const tsconfig = resolve(projectRoot, 'tsconfig.json');
        const tsconfigExists = existsSync(tsconfig);
        checks.push(check('TypeScript config', tsconfigExists,
            tsconfigExists ? 'tsconfig.json found' : 'tsconfig.json missing'));
    } catch {
        checks.push(check('TypeScript config', false, 'Cannot check'));
    }

    // 7. PostgreSQL connection (optional — warn only)
    try {
        const { pingDb } = await import('./db.js');
        const alive = await pingDb();
        checks.push(check('PostgreSQL connection', alive,
            alive ? 'Database reachable' : 'Database unreachable — check .env'));
    } catch {
        checks.push(check('PostgreSQL connection', false,
            'Cannot check — db module error', true));
    }

    // 8. Proxy configuration (optional — warn only)
    const proxyUrls = (process.env.PROXY_URLS ?? '').trim();
    checks.push(check('Proxy configuration', !!proxyUrls,
        proxyUrls ? `${proxyUrls.split(',').length} proxy(ies) configured` : 'No proxies configured — free proxies will be fetched', true));

    // 9. Strict mode: ATS provider validation
    if (strict) {
        try {
            const { loadProviders, fetchJobsForEntry } = await import('../providers/index.js');
            const providers = await loadProviders();
            checks.push(check('Provider discovery', providers.length > 0,
                `${providers.length} provider(s) loaded: ${providers.map(p => p.id).join(', ')}`));

            // Test a simple provider fetch (use remoteok as it requires no config)
            const remoteOk = providers.find(p => p.id === 'remoteok');
            if (remoteOk) {
                try {
                    const jobs = await fetchJobsForEntry({ name: 'RemoteOK Test', provider: 'remoteok' }, remoteOk);
                    checks.push(check('RemoteOK provider test', jobs.length > 0,
                        `Fetched ${jobs.length} job(s) from RemoteOK`));
                } catch (err: any) {
                    checks.push(check('RemoteOK provider test', false,
                        `RemoteOK fetch failed: ${err.message.slice(0, 100)}`, true));
                }
            }
        } catch (err: any) {
            checks.push(check('Provider discovery', false,
                `Provider loading error: ${err.message.slice(0, 100)}`, true));
        }
    }

    return checks;
}

// ─── Report ───────────────────────────────────────────────────────────────────

function printReport(report: DoctorReport): void {
    console.log(`\n${c('bold', '═══ Crawl-Job Doctor ═══')}`);
    console.log(`${c('dim', `Node: ${report.nodeVersion} | ${report.timestamp}`)}\n`);

    for (const check of report.checks) {
        const icon = check.status === 'pass' ? '✓' : check.status === 'warn' ? '⚠' : '✗';
        console.log(`  ${c(check.status, icon)} ${check.name}`);
        // Check messages can embed connection strings or proxy URLs; redact
        // before they reach a terminal, a log file or a support ticket.
        console.log(`    ${c('dim', redactText(check.message))}`);
    }

    console.log(`\n${c('bold', 'Summary:')}`);
    console.log(`  ${c('pass', `${report.passes} passed`)} | ${c('warn', `${report.warnings} warnings`)} | ${c('fail', `${report.errors} errors`)}`);

    if (report.errors > 0) {
        console.log(`\n${c('fail', 'Some checks failed. Run npm run doctor:json for machine-readable output.')}`);
    }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const strict = args.includes('--strict');
    const jsonOutput = args.includes('--json');

    const checks = await runChecks(strict);
    // JSON output is pasted into issues and CI logs; redact it at the source.
    const redactedChecks = checks.map((check) => ({ ...check, message: redactText(check.message) }));
    const report: DoctorReport = {
        timestamp: new Date().toISOString(),
        nodeVersion: process.version,
        checks: redactedChecks,
        errors: redactedChecks.filter(c => c.status === 'fail').length,
        warnings: redactedChecks.filter(c => c.status === 'warn').length,
        passes: redactedChecks.filter(c => c.status === 'pass').length,
    };

    if (jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printReport(report);
    }

    process.exit(report.errors > 0 ? 1 : 0);
}

if (isDirectExecution(import.meta.url)) {
    main().catch((err) => {
        console.error('Doctor check failed:', err);
        process.exit(1);
    });
}
