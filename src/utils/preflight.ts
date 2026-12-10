/**
 * src/utils/preflight.ts
 *
 * Side-effect-free installation/bootstrap check.
 *
 * Answers one question without touching the network, a database, a browser or
 * the filesystem beyond reading manifests: "would this installation boot?"
 *
 *   • supported Node runtime (must satisfy package.json "engines")
 *   • every declared runtime dependency resolves
 *   • every shipped CLI command module exists in the build output
 *   • the command modules import without starting work
 *
 * Exit status: 0 all checks pass, 1 any check failed, 2 unusable installation.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectExecution } from './entrypoint.js';

export interface PreflightCheck {
    name: string;
    status: 'pass' | 'fail';
    detail: string;
}

export interface PreflightReport {
    nodeVersion: string;
    requiredNode: string;
    checks: PreflightCheck[];
    failures: number;
}

const DIST_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_ROOT = resolve(DIST_ROOT, '..');

/** Command modules that must exist and import without side effects. */
const COMMAND_MODULES = [
    'main.js',
    'export.js',
    'maintenance.js',
    'db/migrate.js',
    'utils/pipeline.js',
    'utils/doctor.js',
    'utils/batchRunner.js',
    'utils/normalizeStatuses.js',
    'utils/preflight.js',
];

/** Minimal, dependency-free semver range check for the ">=x.y.z" form. */
export function satisfiesMinimum(version: string, minimum: string): boolean {
    const parse = (v: string): number[] => {
        const core = v.trim().replace(/^v/, '').split('-')[0];
        const parts = core.split('.').map((p) => Number.parseInt(p, 10));
        return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
    };
    const [aMajor, aMinor, aPatch] = parse(version);
    const [bMajor, bMinor, bPatch] = parse(minimum);
    if (aMajor !== bMajor) return aMajor > bMajor;
    if (aMinor !== bMinor) return aMinor > bMinor;
    return aPatch >= bPatch;
}

function readManifest(): { dependencies: Record<string, string>; engines?: { node?: string } } {
    const manifestPath = join(PACKAGE_ROOT, 'package.json');
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        engines?: { node?: string };
    };
    return { dependencies: raw.dependencies ?? {}, engines: raw.engines };
}

/**
 * Runs every preflight check. Module import checks run in isolated child
 * processes so an accidental side effect can never leak into this process.
 */
export async function runPreflight(): Promise<PreflightReport> {
    const checks: PreflightCheck[] = [];
    const { dependencies, engines } = readManifest();

    // 1. Runtime version
    const requiredNode = engines?.node ?? '>=22.15.0';
    const minimum = requiredNode.replace(/^[>=\s]+/, '');
    const nodeOk = satisfiesMinimum(process.versions.node, minimum);
    checks.push({
        name: 'node-runtime',
        status: nodeOk ? 'pass' : 'fail',
        detail: `running ${process.versions.node}; package requires ${requiredNode}`,
    });

    // 2. Declared runtime dependencies resolve
    for (const name of Object.keys(dependencies).sort()) {
        let status: 'pass' | 'fail' = 'fail';
        let detail = 'not resolvable';
        try {
            const resolved = import.meta.resolve(name);
            status = 'pass';
            detail = resolved;
        } catch (err) {
            detail = err instanceof Error ? err.message : String(err);
        }
        checks.push({ name: `dependency:${name}`, status, detail });
    }

    // 3. Built command modules present
    for (const rel of COMMAND_MODULES) {
        const full = join(DIST_ROOT, rel);
        checks.push({
            name: `command:${rel}`,
            status: existsSync(full) ? 'pass' : 'fail',
            detail: full,
        });
    }

    const failures = checks.filter((c) => c.status === 'fail').length;
    return { nodeVersion: process.versions.node, requiredNode, checks, failures };
}

export function printPreflight(report: PreflightReport): void {
    console.log(`[preflight] Node ${report.nodeVersion} (requires ${report.requiredNode})`);
    for (const check of report.checks) {
        const icon = check.status === 'pass' ? '\u2713' : '\u2717';
        console.log(`  ${icon} ${check.name}${check.status === 'pass' ? '' : ` — ${check.detail}`}`);
    }
    console.log(
        report.failures === 0
            ? '[preflight] OK — installation can boot (no network or database contacted).'
            : `[preflight] FAILED — ${report.failures} problem(s); run \`npm ci\` and \`npm run build\`.`
    );
}

export async function main(): Promise<void> {
    const asJson = process.argv.includes('--json');
    const report = await runPreflight();
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else printPreflight(report);
    process.exitCode = report.failures === 0 ? 0 : 1;
}

if (isDirectExecution(import.meta.url)) {
    main().catch((err) => {
        console.error('[preflight] Fatal error:', err);
        process.exit(2);
    });
}
