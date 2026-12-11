import { storageRoot } from '../utils/statePaths.js';
import { z } from 'zod';
import * as path from 'path';

/**
 * Environment schema. Parsed exactly once, by `src/config/env.ts`.
 *
 * Rules:
 *  - booleans accept true/false/1/0/yes/no/on/off and reject anything else;
 *    a misspelled flag must never silently mean `true`.
 *  - counts and intervals are positive integers with an upper bound;
 *  - URLs must be absolute http(s);
 *  - warning/critical threshold pairs must be ordered, otherwise the health
 *    report can never reach one of its states.
 */

const TRUE_WORDS = ['true', '1', 'yes', 'on'];
const FALSE_WORDS = ['false', '0', 'no', 'off'];

function parseBool(value: unknown): unknown {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'boolean') return value;
    const token = String(value).trim().toLowerCase();
    if (TRUE_WORDS.includes(token)) return true;
    if (FALSE_WORDS.includes(token)) return false;
    // Return the raw token so Zod reports a type error instead of guessing.
    return value;
}

const bool = z.preprocess(parseBool, z.boolean());
const boolStrictTrue = bool.default(false);
const boolUnlessFalse = bool.default(true);

const numeric = z.preprocess((v) => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v === 'string') return Number(v);
    return v;
}, z.number().finite());

const positiveInt = (max: number) => numeric.pipe(z.number().int().positive().max(max));
const percent = (max: number) => numeric.pipe(z.number().min(0).max(max));

const numOrNullFromTruthy = z.preprocess((v) => {
    if (v === undefined) return null;
    if (typeof v === 'string') return v ? Number(v) : null;
    return v;
}, z.number().finite().positive().nullable());

const urlOrEmpty = z.string().refine((v) => {
    if (v === '') return true;
    try {
        const u = new URL(v);
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
        return false;
    }
}, { message: 'expected an absolute http(s) URL or an empty string' });

const searchQueriesJson = z
    .string()
    .optional()
    .superRefine((val, ctx) => {
        if (!val) return;
        try {
            const parsed = JSON.parse(val);
            if (!Array.isArray(parsed)) {
                ctx.addIssue({ code: 'custom', message: 'Expected a JSON array' });
                return;
            }
            parsed.forEach((entry, i) => {
                if (!entry || typeof entry !== 'object') {
                    ctx.addIssue({ code: 'custom', message: `Entry ${i} must be an object` });
                    return;
                }
                if (typeof entry.keywords !== 'string' || entry.keywords.trim() === '') {
                    ctx.addIssue({ code: 'custom', message: `Entry ${i} needs a non-empty "keywords" string` });
                }
                if (entry.max_results !== undefined &&
                    !(typeof entry.max_results === 'number' && entry.max_results > 0)) {
                    ctx.addIssue({ code: 'custom', message: `Entry ${i} has an invalid "max_results"` });
                }
            });
        } catch {
            ctx.addIssue({ code: 'custom', message: 'Invalid JSON (expected a JSON array)' });
        }
    });

export const envSchema = z.object({
    DATABASE_URL: z.string().optional(),
    PGHOST: z.string().default('localhost'),
    PGPORT: z.coerce.number().int().min(1).max(65535).default(5432),
    PGUSER: z.string().optional(),
    PGPASSWORD: z.string().optional(),
    PGDATABASE: z.string().default('crawl_job'),
    PGSSL: boolStrictTrue,
    PGSSL_INSECURE: boolStrictTrue,
    PG_POOL_MAX: positiveInt(100).default(10),

    PROXY_URLS: z.string().default(''),
    PROXY_MIN_COUNT: positiveInt(1000).default(5),
    PROXY_REFRESH_INTERVAL_MINUTES: positiveInt(24 * 60).default(15),

    MIN_JOBS_BEFORE_HEADLESS: positiveInt(100000).default(15),
    HEADLESS_SKIP_THRESHOLD: positiveInt(100000).default(25),
    HEADLESS_MAX_CONCURRENCY: positiveInt(64).default(5),
    ENABLE_DOMAIN_RATE_LIMITING: boolUnlessFalse,
    ENABLE_INDEED: boolStrictTrue,
    ENABLE_LINKEDIN: boolStrictTrue,
    LINKEDIN_COOKIE: z.string().optional(),
    SEARCH_QUERIES: searchQueriesJson,

    BASE_DELAY_MS: numOrNullFromTruthy.default(null),
    RANDOM_DELAY_RANGE_MS: numOrNullFromTruthy.default(null),
    OFF_HOURS_START: numeric.pipe(z.number().int().min(0).max(23)).default(22),
    OFF_HOURS_END: numeric.pipe(z.number().int().min(0).max(23)).default(6),
    RATE_LIMIT_BACKOFF_MULTIPLIER: z.preprocess(
        value => value === '' ? undefined : value,
        numeric.pipe(z.number().min(1).max(10)).optional(),
    ),
    MAX_BACKOFF_ATTEMPTS: positiveInt(20).default(5),

    DEDUP_ENABLED: boolUnlessFalse,
    DEDUP_LOG_SKIPPED: boolUnlessFalse,
    DEDUP_RETENTION_DAYS: positiveInt(10000).default(30),
    ARCHIVE_AFTER_DAYS: positiveInt(10000).default(7),
    DELETE_AFTER_DAYS: positiveInt(10000).default(90),
    HEALTH_CHECK_INTERVAL_MS: positiveInt(24 * 60 * 60 * 1000).default(5 * 60_000),

    SERPER_API_KEY: z.string().default(''),
    JSEARCH_API_KEY: z.string().default(''),
    JSEARCH_API_KEYS_ROTATION: z.string().default(''),
    JSEARCH_KEY_COOLDOWN_MS: positiveInt(7 * 24 * 60 * 60 * 1000).default(3600000),

    CLOUD_UPLOAD_ENABLED: boolStrictTrue,
    CRAWLEE_STORAGE_DIR: z.string().default(storageRoot()),
    S3_BUCKET: z.string().default(''),
    S3_REGION: z.string().default('ap-south-1'),
    S3_ACCESS_KEY: z.string().default(''),
    S3_SECRET_KEY: z.string().default(''),
    S3_ENDPOINT: urlOrEmpty.default(''),

    OLLAMA_BASE_URL: urlOrEmpty.default('http://localhost:11434'),
    CUSTOM_BASE_URL: urlOrEmpty.default(''),
    CUSTOM_API_KEY: z.string().optional(),
    CUSTOM_API_STYLE: z.enum(['openai', 'anthropic']).default('openai'),
    CUSTOM_MODEL: z.string().optional(),
    OLLAMA_MODEL: z.string().default('qwen3.5'),
    OLLAMA_TIMEOUT_MS: positiveInt(600000).default(120000),
    OLLAMA_TEMPERATURE: percent(2).default(0),
    OLLAMA_MAX_TOKENS: positiveInt(200000).default(4096),

    ALERT_SLACK_WEBHOOK: urlOrEmpty.default(''),
    ALERT_WEBHOOK_URL: urlOrEmpty.default(''),
    ALERT_EMAIL: z.string().default(''),
    ALERT_COOLDOWN_MIN: positiveInt(24 * 60).default(15),
    ENABLE_ALERTS: boolUnlessFalse,

    HEALTH_FAILURE_RATE_WARN_PCT: percent(100).default(70),
    HEALTH_FAILURE_RATE_CRIT_PCT: percent(100).default(40),
    HEALTH_NO_PROGRESS_WARN_MIN: positiveInt(100000).default(20),
    HEALTH_NO_PROGRESS_CRIT_MIN: positiveInt(100000).default(45),
    HEALTH_MEMORY_WARN_MB: positiveInt(1_000_000).default(2500),
    HEALTH_MEMORY_CRIT_MB: positiveInt(1_000_000).default(3500),
    HEALTH_RATE_LIMIT_WARN_COUNT: positiveInt(1_000_000).default(10),
    HEALTH_RATE_LIMIT_CRIT_COUNT: positiveInt(1_000_000).default(30),
    HEALTH_PROXY_FAIL_WARN_COUNT: positiveInt(1_000_000).default(5),
    HEALTH_PROXY_FAIL_CRIT_COUNT: positiveInt(1_000_000).default(20),
    HEALTH_ZERO_JOBS_AFTER_MIN: positiveInt(100000).default(10),

    CRAWLEE_LOG_LEVEL: z.string().default(''),
    METRICS_FLUSH_INTERVAL_MS: positiveInt(24 * 60 * 60 * 1000).default(120_000),
})
    .passthrough()
    .superRefine((cfg, ctx) => {
        const order = (warn: number, crit: number, lowerIsWorse: boolean) => {
            const ok = lowerIsWorse ? warn > crit : warn < crit;
            if (!ok) {
                ctx.addIssue({
                    code: 'custom',
                    message: `warning threshold must be ${lowerIsWorse ? 'above' : 'below'} the critical threshold`,
                });
            }
        };
        order(cfg.HEALTH_FAILURE_RATE_WARN_PCT, cfg.HEALTH_FAILURE_RATE_CRIT_PCT, true);
        order(cfg.HEALTH_NO_PROGRESS_WARN_MIN, cfg.HEALTH_NO_PROGRESS_CRIT_MIN, false);
        order(cfg.HEALTH_MEMORY_WARN_MB, cfg.HEALTH_MEMORY_CRIT_MB, false);
        order(cfg.HEALTH_RATE_LIMIT_WARN_COUNT, cfg.HEALTH_RATE_LIMIT_CRIT_COUNT, false);
        order(cfg.HEALTH_PROXY_FAIL_WARN_COUNT, cfg.HEALTH_PROXY_FAIL_CRIT_COUNT, false);
        if (cfg.HEADLESS_SKIP_THRESHOLD < cfg.MIN_JOBS_BEFORE_HEADLESS) {
            ctx.addIssue({
                code: 'custom',
                message: 'HEADLESS_SKIP_THRESHOLD must be >= MIN_JOBS_BEFORE_HEADLESS',
            });
        }
    });

export type Env = z.infer<typeof envSchema>;
