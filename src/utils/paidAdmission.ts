/**
 * W19/W29 — paid-request admission.
 *
 * A paid search request is reserved before it is sent and stays charged for the
 * day, including uncertain failures. The ledger is per date and per source, so a
 * second provider can never overwrite the first provider's spend. Admission
 * fails closed: an invalid budget, a corrupt ledger or a spent cap denies the
 * request instead of guessing.
 *
 * This module owns the admission contract. Durable multi-process accounting and
 * model pricing remain W29 work; the on-disk ledger already keeps dated entries
 * per source and never resets spend on a provider switch.
 */

import { storageRoot } from './statePaths.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type PaidSource = 'serper' | 'jsearch';

export type AdmissionDenialCode =
    | 'misconfigured'
    | 'budget_exceeded'
    | 'corrupt_ledger'
    | 'state_unavailable';

export type AdmissionResult =
    | {
          ok: true;
          reservationId: string;
          source: PaidSource;
          date: string;
          estimatedCostUSD: number | null;
          remainingRequests: number | null;
          remainingCostUSD: number | null;
      }
    | { ok: false; code: AdmissionDenialCode; message: string };

export interface SourceUsage {
    requests: number;
    estimatedCostUSD: number;
    unknownPriceRequests: number;
}

interface AdmissionLedger {
    version: 1;
    days: Record<string, { sources: Record<string, SourceUsage> }>;
}

const SOURCE_PRICE_ENV: Record<PaidSource, string> = {
    serper: 'SERPER_COST_PER_REQUEST_USD',
    jsearch: 'JSEARCH_COST_PER_REQUEST_USD',
};

/** In-process mutex: the supported worker scope is one process. */
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(work: () => Promise<T> | T): Promise<T> {
    const run = queue.then(work, work);
    queue = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

function statePath(): string {
    const dir = process.env.PAID_ADMISSION_STATE_DIR
        ? resolve(process.env.PAID_ADMISSION_STATE_DIR)
        : storageRoot();
    return join(dir, 'paid-admission.json');
}

export function todayKey(now = new Date()): string {
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function emptyLedger(): AdmissionLedger {
    return { version: 1, days: {} };
}

/**
 * Reads the ledger. A missing file is an empty ledger; an unreadable or
 * non-conforming file is an error, so spend cannot be silently forgotten.
 */
function readLedger(): { ok: true; ledger: AdmissionLedger } | { ok: false; message: string } {
    const path = statePath();
    if (!existsSync(path)) {
        return { ok: true, ledger: emptyLedger() };
    }

    try {
        const parsed = JSON.parse(readFileSync(path, 'utf-8')) as AdmissionLedger;
        if (!parsed || parsed.version !== 1 || typeof parsed.days !== 'object' || parsed.days === null) {
            return { ok: false, message: `paid admission ledger at ${path} has an unexpected shape` };
        }
        return { ok: true, ledger: parsed };
    } catch (error) {
        return {
            ok: false,
            message: `paid admission ledger at ${path} is unreadable: ${
                error instanceof Error ? error.message : 'unknown error'
            }`,
        };
    }
}

function writeLedger(ledger: AdmissionLedger): void {
    const path = statePath();
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    renameSync(temp, path);
}

function readLimit(name: string, integer: boolean): { ok: true; value: number | null } | { ok: false; message: string } {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return { ok: true, value: null };

    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
        return {
            ok: false,
            message: `${name} must be a non-negative ${integer ? 'integer' : 'number'}, got "${raw}"`,
        };
    }

    return { ok: true, value };
}

function readPrice(source: PaidSource): { ok: true; value: number | null } | { ok: false; message: string } {
    const name = SOURCE_PRICE_ENV[source];
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return { ok: true, value: null };

    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
        return { ok: false, message: `${name} must be a non-negative number, got "${raw}"` };
    }

    return { ok: true, value };
}

function usageFor(ledger: AdmissionLedger, date: string, source: PaidSource): SourceUsage {
    const day = ledger.days[date] ?? { sources: {} };
    const usage = day.sources[source] ?? { requests: 0, estimatedCostUSD: 0, unknownPriceRequests: 0 };
    return { ...usage };
}

export function readPaidAdmissionState(date = todayKey()): Record<string, SourceUsage> {
    const read = readLedger();
    if (!read.ok) return {};
    return read.ledger.days[date]?.sources ?? {};
}

/**
 * Reserves one paid request for a source. Returns a denial with a reason when
 * the request must not be sent.
 */
export async function reservePaidRequest(source: PaidSource, units = 1): Promise<AdmissionResult> {
    return serialized((): AdmissionResult => {
        if (!Number.isInteger(units) || units <= 0) {
            return { ok: false, code: 'misconfigured', message: 'paid request units must be a positive integer' };
        }

        const requestCap = readLimit('PAID_SEARCH_DAILY_REQUEST_BUDGET', true);
        if (!requestCap.ok) return { ok: false, code: 'misconfigured', message: requestCap.message };

        const costCap = readLimit('PAID_SEARCH_DAILY_COST_USD', false);
        if (!costCap.ok) return { ok: false, code: 'misconfigured', message: costCap.message };

        const price = readPrice(source);
        if (!price.ok) return { ok: false, code: 'misconfigured', message: price.message };

        const read = readLedger();
        if (!read.ok) {
            return {
                ok: false,
                code: 'corrupt_ledger',
                message: `${read.message}; paid admission is closed until an operator repairs it`
            };
        }

        const ledger = read.ledger;
        const date = todayKey();
        const usage = usageFor(ledger, date, source);
        const dayTotals = Object.values(ledger.days[date]?.sources ?? {}).reduce(
            (total, entry) => ({
                requests: total.requests + entry.requests,
                cost: total.cost + entry.estimatedCostUSD,
            }),
            { requests: 0, cost: 0 }
        );

        if (requestCap.value !== null && dayTotals.requests + units > requestCap.value) {
            return {
                ok: false,
                code: 'budget_exceeded',
                message: `daily paid-request budget reached (${dayTotals.requests}/${requestCap.value}) for ${date}`
            };
        }

        if (costCap.value !== null && price.value !== null) {
            const projected = dayTotals.cost + price.value * units;
            if (projected > costCap.value) {
                return {
                    ok: false,
                    code: 'budget_exceeded',
                    message: `daily paid-search cost cap reached ($${dayTotals.cost.toFixed(4)}/$${costCap.value.toFixed(2)}) for ${date}`
                };
            }
        }

        const estimated = price.value === null ? null : price.value * units;
        usage.requests += units;
        usage.estimatedCostUSD += estimated ?? 0;
        if (estimated === null) usage.unknownPriceRequests += units;

        ledger.days[date] = ledger.days[date] ?? { sources: {} };
        ledger.days[date].sources[source] = usage;

        try {
            writeLedger(ledger);
        } catch (error) {
            return {
                ok: false,
                code: 'state_unavailable',
                message: `cannot record the paid reservation: ${
                    error instanceof Error ? error.message : 'unknown error'
                }`
            };
        }

        return {
            ok: true,
            reservationId: `${date}:${source}:${usage.requests}`,
            source,
            date,
            estimatedCostUSD: estimated,
            remainingRequests:
                requestCap.value === null ? null : Math.max(0, requestCap.value - dayTotals.requests - units),
            remainingCostUSD:
                costCap.value === null || estimated === null
                    ? null
                    : Math.max(0, costCap.value - dayTotals.cost - estimated)
        };
    });
}

/**
 * Quarantines a corrupt ledger so an operator can inspect it. The corrupt file
 * is copied, never deleted, and the repaired ledger starts empty by explicit
 * operator action (this function is not called automatically).
 */
export function quarantineCorruptLedger(): string | null {
    const path = statePath();
    if (!existsSync(path)) return null;
    const target = `${path}.corrupt-${Date.now()}`;
    copyFileSync(path, target);
    return target;
}
