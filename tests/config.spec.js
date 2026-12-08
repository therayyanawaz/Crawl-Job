/**
 * W06 — configuration bootstrap: precedence, validation and redaction.
 *
 * Every case runs in a fresh process with a temp working directory, so the
 * result reflects what the crawler would actually read from the environment.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve('dist', 'config', 'show.js');

const CONFIG_KEYS = [
    'DATABASE_URL', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE',
    'PGSSL', 'PGSSL_INSECURE', 'PG_POOL_MAX', 'DB_HOST', 'DB_PORT', 'DB_USER',
    'DB_PASSWORD', 'DB_NAME', 'SERPER_API_KEY', 'JSEARCH_API_KEY',
    'HEADLESS_MAX_CONCURRENCY', 'MIN_JOBS_BEFORE_HEADLESS', 'HEADLESS_SKIP_THRESHOLD',
    'ENABLE_INDEED', 'ENABLE_LINKEDIN', 'OLLAMA_BASE_URL', 'OLLAMA_TEMPERATURE',
    'SEARCH_QUERIES', 'LINKEDIN_COOKIE', 'HEALTH_MEMORY_WARN_MB',
    'HEALTH_MEMORY_CRIT_MB', 'DELETE_AFTER_DAYS', 'ALERT_WEBHOOK_URL',
];

function cleanEnv() {
    const env = { ...process.env };
    for (const key of CONFIG_KEYS) delete env[key];
    return env;
}

function runConfig(overrides = {}, args = ['--json']) {
    const dir = mkdtempSync(join(tmpdir(), 'crawl-config-'));
    try {
        return spawnSync(process.execPath, [CLI, ...args], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 30_000,
            env: { ...cleanEnv(), ...overrides },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const tests = [];

function expectFailure(name, overrides, needle) {
    tests.push({
        name,
        run: async () => {
            const result = runConfig(overrides);
            if (result.status === 0) throw new Error('expected a validation failure, got exit 0');
            if (result.status !== 2) throw new Error(`expected exit 2 (config error), got ${result.status}`);
            const output = `${result.stdout}\n${result.stderr}`;
            if (!output.includes(needle)) {
                throw new Error(`error output did not mention ${JSON.stringify(needle)}:\n${output.slice(0, 400)}`);
            }
        },
    });
}

tests.push({
    name: 'defaults parse and expose the documented values',
    run: async () => {
        const result = runConfig();
        if (result.status !== 0) throw new Error(`expected exit 0, got ${result.status}: ${result.stderr}`);
        const cfg = JSON.parse(result.stdout);
        if (cfg.PGHOST !== 'localhost') throw new Error(`PGHOST default: ${cfg.PGHOST}`);
        if (cfg.HEADLESS_MAX_CONCURRENCY !== 5) throw new Error('concurrency default');
        if (cfg.SERPER_API_KEY !== '') throw new Error('serper default must be empty');
    },
});

tests.push({
    name: 'secrets are redacted in the effective configuration',
    run: async () => {
        const result = runConfig({
            SERPER_API_KEY: 'serper-secret-value',
            PGPASSWORD: 'db-password-value',
            LINKEDIN_COOKIE: 'li-cookie-value',
            ALERT_WEBHOOK_URL: 'https://hooks.example.com/T000/B000/secret-token',
        });
        if (result.status !== 0) throw new Error(`expected exit 0, got ${result.status}: ${result.stderr}`);
        for (const secret of ['serper-secret-value', 'db-password-value', 'li-cookie-value', 'secret-token']) {
            if (result.stdout.includes(secret)) throw new Error(`leaked ${secret}`);
        }
        const cfg = JSON.parse(result.stdout);
        if (cfg.SERPER_API_KEY !== '<set>') throw new Error('serper must be marked set');
    },
});

tests.push({
    name: 'DB aliases apply only when the canonical variable is absent',
    run: async () => {
        const aliasOnly = runConfig({ DB_HOST: 'alias-host', DB_NAME: 'alias-db' });
        if (aliasOnly.status !== 0) throw new Error(aliasOnly.stderr);
        const a = JSON.parse(aliasOnly.stdout);
        if (a.PGHOST !== 'alias-host' || a.PGDATABASE !== 'alias-db') throw new Error('alias was not applied');

        const conflict = runConfig({ PGHOST: 'canonical-host', DB_HOST: 'alias-host' });
        if (conflict.status !== 0) throw new Error(conflict.stderr);
        const c = JSON.parse(conflict.stdout);
        if (c.PGHOST !== 'canonical-host') throw new Error(`canonical must win, got ${c.PGHOST}`);
    },
});

expectFailure('a misspelled boolean fails instead of becoming true', { ENABLE_INDEED: 'ture' }, 'ENABLE_INDEED');
expectFailure('negative concurrency is rejected', { HEADLESS_MAX_CONCURRENCY: '-1' }, 'HEADLESS_MAX_CONCURRENCY');
expectFailure('fractional pool size is rejected', { PG_POOL_MAX: '2.5' }, 'PG_POOL_MAX');
expectFailure('a scheme-less URL is rejected', { OLLAMA_BASE_URL: 'localhost:11434' }, 'OLLAMA_BASE_URL');
expectFailure('an inverted threshold pair is rejected', { HEALTH_MEMORY_WARN_MB: '5000', HEALTH_MEMORY_CRIT_MB: '1000' }, 'threshold');
expectFailure('a malformed query document is rejected', { SEARCH_QUERIES: '[{"keywords":""}]' }, 'keywords');

tests.push({
    name: 'a valid query document parses',
    run: async () => {
        const result = runConfig({ SEARCH_QUERIES: '[{"keywords":"platform engineer","max_results":25}]' });
        if (result.status !== 0) throw new Error(result.stderr);
        const cfg = JSON.parse(result.stdout);
        if (!String(cfg.SEARCH_QUERIES).includes('platform engineer')) throw new Error('query not preserved');
    },
});

tests.push({
    name: 'the human-readable form also redacts',
    run: async () => {
        const result = runConfig({ SERPER_API_KEY: 'another-secret' }, []);
        if (result.status !== 0) throw new Error(result.stderr);
        if (!result.stdout.includes('Effective configuration')) throw new Error('missing header');
        if (result.stdout.includes('another-secret')) throw new Error('secret leaked in human output');
    },
});

tests.push({
    name: 'a command refuses to start with an invalid environment',
    run: async () => {
        const dir = mkdtempSync(join(tmpdir(), 'crawl-cli-'));
        try {
            const result = spawnSync(process.execPath, [resolve('dist', 'maintenance.js'), 'status'], {
                cwd: dir,
                encoding: 'utf8',
                timeout: 30_000,
                env: { ...cleanEnv(), HEADLESS_MAX_CONCURRENCY: '0' },
            });
            if (result.status !== 2) throw new Error(`expected exit 2, got ${result.status}: ${result.stderr}`);
            if (!result.stderr.includes('HEADLESS_MAX_CONCURRENCY')) throw new Error('config error not reported');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

export default tests;