/**
 * src/utils/entrypoint.ts
 *
 * Shared CLI bootstrap guard.
 *
 * Every shipped command is `export async function main()` plus this guard, so
 * importing a command module (for tests, type checking or tooling) cannot
 * accidentally start a crawl, open a database connection, contact a provider or
 * write to the tracker. Only direct execution runs the command.
 *
 * The module's own URL is a required argument on purpose: a default of
 * `import.meta.url` is evaluated inside *this* module, so every caller that
 * relied on it silently compared against entrypoint.ts and never ran.
 */

import { pathToFileURL } from 'node:url';

/**
 * True when the module identified by `moduleUrl` is the process entrypoint.
 *
 * @param moduleUrl The calling module's `import.meta.url`.
 */
export function isDirectExecution(moduleUrl: string): boolean {
    const invoked = process.argv[1];
    if (!invoked || !moduleUrl) return false;
    try {
        return pathToFileURL(invoked).href === moduleUrl;
    } catch {
        return false;
    }
}

/**
 * Runs a CLI entrypoint when executed directly and exits non-zero on failure.
 *
 * @param main       The command implementation.
 * @param label      Human-readable suffix for error messages (e.g. 'Maintenance').
 * @param moduleUrl  The calling module's `import.meta.url`.
 * @param exitCode   Exit status used for unexpected failures (default 1).
 */
export function runCli(
    main: () => Promise<void>,
    label: string,
    moduleUrl: string,
    exitCode = 1
): void {
    if (!isDirectExecution(moduleUrl)) return;
    main().catch((err) => {
        console.error(`[${label}] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(exitCode);
    });
}
