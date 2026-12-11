/**
 * W29 — durable cost admission with an aggregate and per-provider ceiling.
 *
 * The old guard stored one provider's counters in one file: switching provider
 * silently reset the ledger, an unreadable file reset it to zero, and the
 * check ran before the request while the spend was written after it, so two
 * concurrent calls could both pass a budget that only one of them could afford.
 *
 * Here every provider's counter lives in one durable ledger keyed by UTC day.
 * Admission charges the request's estimated cost up front, and the actual
 * usage is recorded afterwards. An unreadable ledger fails closed.
 */

import { costLedgerFile } from './statePaths.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import path from 'path';

const costPer1MTokens: Record<string, number> = {
    anthropic: 10.0,
    openai: 12.0,
    // ChatGPT subscription: usage is covered by the plan, not per-token billing.
    'openai-codex': 0,
    // Device-code OAuth sign-ins: usage is covered by the subscription plan.
    'xai-oauth': 0,
    'minimax-oauth': 0,
    'qwen-oauth': 0,
    google: 3.5,
    groq: 0.27,
    cerebras: 0.6,
    openrouter: 5.0,
    mistral: 8.0,
    xai: 5.0,
    zai: 3.0,
    moonshot: 3.0,
    ollama: 0,
    lmstudio: 0,
    default: 5.0,
};

export interface ProviderUsage {
    tokens: number;
    costUSD: number;
    requests: number;
}

export interface CostLedger {
    date: string;
    providers: Record<string, ProviderUsage>;
}

export interface AdmissionDecision {
    admitted: boolean;
    reason: 'admitted' | 'aggregate-budget-exceeded' | 'provider-budget-exceeded' | 'ledger-unreadable';
    provider: string;
    estimatedCostUSD: number;
    spentTotalUSD: number;
    spentProviderUSD: number;
    limitTotalUSD: number;
    limitProviderUSD: number;
}

function ledgerPath(): string {
    return costLedgerFile();
}

export function costPerToken(provider: string): number {
    return (costPer1MTokens[provider] ?? costPer1MTokens.default) / 1_000_000;
}

export function estimateCostUSD(provider: string, tokens: number): number {
    return Math.max(0, tokens) * costPerToken(provider);
}

export function todayKey(now: Date = new Date()): string {
    return now.toISOString().slice(0, 10);
}

export type LedgerRead = { ok: true; ledger: CostLedger } | { ok: false; error: string };

export function readLedger(): LedgerRead {
    const file = ledgerPath();
    if (!existsSync(file)) return { ok: true, ledger: { date: todayKey(), providers: {} } };
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CostLedger>;
        if (!parsed || typeof parsed !== 'object' || !parsed.providers || typeof parsed.providers !== 'object') {
            return { ok: false, error: 'ledger has an unexpected shape' };
        }
        if (parsed.date !== todayKey()) {
            return { ok: true, ledger: { date: todayKey(), providers: {} } };
        }
        const providers: Record<string, ProviderUsage> = {};
        for (const [name, usage] of Object.entries(parsed.providers)) {
            providers[name] = {
                tokens: Number(usage?.tokens ?? 0),
                costUSD: Number(usage?.costUSD ?? 0),
                requests: Number(usage?.requests ?? 0),
            };
        }
        return { ok: true, ledger: { date: parsed.date, providers } };
    } catch (err) {
        return { ok: false, error: (err as Error).message };
    }
}

function writeLedger(ledger: CostLedger): void {
    const file = ledgerPath();
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(ledger, null, 2));
    renameSync(tmp, file);
}

export function limits(): { totalUSD: number; providerUSD: number } {
    const total = Number.parseFloat(process.env.LLM_DAILY_BUDGET_USD ?? '1.00');
    const providerRaw = process.env.LLM_PROVIDER_DAILY_BUDGET_USD;
    return {
        totalUSD: Number.isFinite(total) ? total : 1.0,
        providerUSD:
            providerRaw === undefined || providerRaw === '' || !Number.isFinite(Number.parseFloat(providerRaw))
                ? Number.POSITIVE_INFINITY
                : Number.parseFloat(providerRaw),
    };
}

function totals(ledger: CostLedger): number {
    return Object.values(ledger.providers).reduce((sum, usage) => sum + usage.costUSD, 0);
}

function recordSpend(provider: string, costUSD: number, tokens: number, requests: number): void {
    const read = readLedger();
    if (!read.ok) {
        throw new Error(`[CostGuard] refusing to spend against an unreadable ledger: ${read.error}`);
    }
    const ledger = read.ledger;
    const usage = ledger.providers[provider] ?? { tokens: 0, costUSD: 0, requests: 0 };
    ledger.providers[provider] = {
        tokens: usage.tokens + tokens,
        costUSD: usage.costUSD + costUSD,
        requests: usage.requests + requests,
    };
    writeLedger(ledger);
}

/**
 * Reserves estimated cost for one request. Charging before the request is
 * what makes the ceiling hold under concurrency: whoever is admitted has
 * already paid for the right to be there.
 */
export function admit(provider: string, estimatedTokens: number): AdmissionDecision {
    const estimate = estimateCostUSD(provider, estimatedTokens);
    const { totalUSD, providerUSD } = limits();
    const read = readLedger();
    if (!read.ok) {
        console.warn(`[CostGuard] Ledger unreadable (${read.error}) — failing closed.`);
        return {
            admitted: false,
            reason: 'ledger-unreadable',
            provider,
            estimatedCostUSD: estimate,
            spentTotalUSD: 0,
            spentProviderUSD: 0,
            limitTotalUSD: totalUSD,
            limitProviderUSD: providerUSD,
        };
    }

    const ledger = read.ledger;
    const spentTotal = totals(ledger);
    const spentProvider = ledger.providers[provider]?.costUSD ?? 0;
    const base = {
        provider,
        estimatedCostUSD: estimate,
        spentTotalUSD: spentTotal,
        spentProviderUSD: spentProvider,
        limitTotalUSD: totalUSD,
        limitProviderUSD: providerUSD,
    };

    // totalUSD <= 0 is the documented opt-out; a provider limit of Infinity is unset.
    const aggregateBlocked = totalUSD > 0 && spentTotal + estimate > totalUSD;
    const providerBlocked = Number.isFinite(providerUSD) && spentProvider + estimate > providerUSD;
    if (aggregateBlocked) return { ...base, admitted: false, reason: 'aggregate-budget-exceeded' };
    if (providerBlocked) return { ...base, admitted: false, reason: 'provider-budget-exceeded' };

    recordSpend(provider, estimate, estimatedTokens, 1);
    return { ...base, admitted: true, reason: 'admitted' };
}

export function recordTokenUsage(provider: string, totalTokens: number): void {
    recordSpend(provider, estimateCostUSD(provider, totalTokens), totalTokens, 0);
}

export function getDailySpend(provider: string): { tokens: number; costUSD: number } {
    const read = readLedger();
    if (!read.ok) return { tokens: 0, costUSD: 0 };
    const usage = read.ledger.providers[provider];
    return { tokens: usage?.tokens ?? 0, costUSD: usage?.costUSD ?? 0 };
}

export function getDailyTotals(): { costUSD: number; tokens: number; providers: Record<string, ProviderUsage> } {
    const read = readLedger();
    if (!read.ok) return { costUSD: 0, tokens: 0, providers: {} };
    const providers = read.ledger.providers;
    return {
        costUSD: totals(read.ledger),
        tokens: Object.values(providers).reduce((s, u) => s + u.tokens, 0),
        providers,
    };
}

/** True when a request from this provider would be refused (or the ledger is unreadable). */
export function isBudgetExceeded(provider: string): boolean {
    const decision = admit(provider, 0);
    if (decision.reason === 'ledger-unreadable') return true;
    if (decision.admitted) return false;
    console.warn(
        `[CostGuard] 🚫 Daily budget exceeded for ${provider} (${decision.reason}). ` +
        `Provider spent: $${decision.spentProviderUSD.toFixed(4)}, ` +
        `total: $${decision.spentTotalUSD.toFixed(4)}/$${decision.limitTotalUSD.toFixed(2)}.`
    );
    return true;
}
