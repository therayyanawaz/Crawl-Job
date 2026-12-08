/**
 * src/providers/local-parser.ts
 *
 * Local parser provider — runs local scripts to extract job data.
 * Ported from career-ops/providers/local-parser.mjs.
 *
 * SECURITY:
 *   - Only allows interpreters from a whitelist
 *   - Sanitizes interpolated arguments to prevent injection
 *   - Uses execFile (no shell) with pinned cwd to project root
 *   - Configurable timeout and buffer limits
 *   - Must be in project root or a subdirectory
 */

import { execFile } from 'node:child_process';
import { scrubbedEnv } from '../utils/redact.js';
import { resolve, relative } from 'node:path';
import { promisify } from 'node:util';
import type { Provider, ProviderEntry, Job } from './_types.js';

const execFileAsync = promisify(execFile);

const ALLOWED_INTERPRETERS = new Set([
    'python3', 'python',
    'node', 'deno', 'bun',
]);

/** Shells execute arbitrary syntax, so they require an explicit opt-in. */
function shellAllowed(): boolean {
    return process.env.ALLOW_LOCAL_SHELL === '1';
}

function interpreterAllowed(name: string): boolean {
    if (name === 'sh' || name === 'bash') return shellAllowed();
    return ALLOWED_INTERPRETERS.has(name);
}

const LOCAL_PARSER_TIMEOUT_MS = 30_000;
const LOCAL_PARSER_MAX_BUFFER = 10 * 1024 * 1024; // 10MB

/**
 * Sanitizes a value for CLI argument interpolation:
 *   - Rejects values containing shell metacharacters
 *   - Rejects values with path traversal (..)
 *   - Allows alphanumeric, underscores, hyphens, dots, forward slashes, @, :, spaces
 */
function sanitizeArg(value: string): string {
    if (typeof value !== 'string') return '';
    if (value.includes('..') || value.includes('\n')) {
        throw new Error('Sanitization rejected value containing path traversal or newline');
    }
    if (/[;|&`$(){}\[\]<>!#~*?\\]/.test(value)) {
        throw new Error('Sanitization rejected value with shell metacharacters');
    }
    return value;
}

const provider: Provider = {
    id: 'local-parser',

    detect(entry: ProviderEntry): ProviderEntry | null {
        // Only activate when command or script is provided
        if (!entry.command && !entry.script) return null;
        return { ...entry };
    },

    async fetch(entry: ProviderEntry, _ctx: any): Promise<Job[]> {
        const projectRoot = process.cwd();
        const company = (entry.name as string) || 'Unknown Company';

        // Resolve command or script
        let command: string;
        let args: string[];

        if (typeof entry.command === 'string') {
            // Parse command string into command + args
            const parts = entry.command.trim().split(/\s+/);
            command = parts[0];
            args = parts.slice(1);
        } else if (typeof entry.script === 'string') {
            // Infer interpreter from script extension or entry config
            const interpreter = (entry.interpreter as string) || 'node';
            if (!interpreterAllowed(interpreter)) {
                throw new Error(`Disallowed interpreter: ${interpreter}. Allowed: ${[...ALLOWED_INTERPRETERS].join(', ')}`);
            }
            command = interpreter;
            args = [entry.script as string];
        } else {
            return [];
        }

        // Ensure command is in the whitelist if it's an interpreter
        if (!interpreterAllowed(command)) {
            // For non-interpreter commands, validate they resolve within the project root
            const resolved = resolve(projectRoot, command);
            const rel = relative(projectRoot, resolved);
            if (rel.startsWith('..')) {
                throw new Error(`Command "${command}" resolves outside the project root`);
            }
        }

        // Sanitize template interpolations in args
        const sanitizedArgs = args.map((arg) => {
            let result = arg
                .replace(/\{careers_url\}/g, sanitizeArg((entry.careers_url as string) ?? ''))
                .replace(/\{company\}/g, sanitizeArg(company))
                .replace(/\{name\}/g, sanitizeArg((entry.name as string) ?? ''));
            return result;
        });

        // Execute
        try {
            const { stdout } = await execFileAsync(command, sanitizedArgs, {
                cwd: projectRoot,
                timeout: LOCAL_PARSER_TIMEOUT_MS,
                maxBuffer: LOCAL_PARSER_MAX_BUFFER,
                // W14: the child gets what it needs to run, never the API keys.
                env: { ...scrubbedEnv(), PATH: process.env.PATH },
            });

            // Parse JSON output
            let data: any;
            try {
                data = JSON.parse(stdout);
            } catch {
                // Try to find JSON in output
                const jsonMatch = stdout.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
                if (jsonMatch) {
                    data = JSON.parse(jsonMatch[1]);
                } else {
                    throw new Error('No valid JSON found in script output');
                }
            }

            // Normalize: accept array, or {jobs:[]}, or {results:[]}
            const rawJobs: any[] = Array.isArray(data)
                ? data
                : data.jobs ?? data.results ?? [];

            if (!Array.isArray(rawJobs)) return [];

            return rawJobs
                .filter((j: any) => j.title && j.url)
                .map((j: any) => ({
                    title: j.title,
                    url: j.url,
                    company: j.company ?? company,
                    location: j.location ?? '',
                    description: j.description ?? '',
                    postedAt: j.postedAt ?? j.posted_at ?? undefined,
                    source: 'local-parser',
                }));
        } catch (err: any) {
            if (err.code === 'ETIMEDOUT' || err.killed) {
                throw new Error(`Local parser timed out after ${LOCAL_PARSER_TIMEOUT_MS}ms`);
            }
            throw err;
        }
    },
};

export default provider;
