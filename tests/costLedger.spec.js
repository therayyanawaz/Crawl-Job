/** W29 — durable aggregate and per-provider cost admission. */

const tests = [];

async function withLedger(fn) {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawljob-ledger-'));
    const file = path.join(dir, 'ledger.json');
    const previous = process.env.COST_LEDGER_PATH;
    const budget = process.env.LLM_DAILY_BUDGET_USD;
    const providerBudget = process.env.LLM_PROVIDER_DAILY_BUDGET_USD;
    process.env.COST_LEDGER_PATH = file;
    delete process.env.LLM_DAILY_BUDGET_USD;
    delete process.env.LLM_PROVIDER_DAILY_BUDGET_USD;
    try {
        const mod = await import('../dist/utils/costGuard.js?v=' + Date.now() + Math.random());
        return await fn(mod, file, fs);
    } finally {
        if (previous === undefined) delete process.env.COST_LEDGER_PATH; else process.env.COST_LEDGER_PATH = previous;
        if (budget === undefined) delete process.env.LLM_DAILY_BUDGET_USD; else process.env.LLM_DAILY_BUDGET_USD = budget;
        if (providerBudget === undefined) delete process.env.LLM_PROVIDER_DAILY_BUDGET_USD; else process.env.LLM_PROVIDER_DAILY_BUDGET_USD = providerBudget;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

tests.push({
    name: 'switching provider no longer resets the ledger',
    run: async () => {
        await withLedger(async (cg) => {
            cg.recordTokenUsage('openai', 1000);
            cg.recordTokenUsage('anthropic', 1000);
            const totals = cg.getDailyTotals();
            if (!totals.providers.openai || !totals.providers.anthropic) {
                throw new Error('one provider erased the other: ' + JSON.stringify(totals.providers));
            }
            if (totals.costUSD <= 0) throw new Error('aggregate total not tracked');
        });
    },
});

tests.push({
    name: 'admission charges the estimate up front, so a ceiling holds',
    run: async () => {
        await withLedger(async (cg) => {
            process.env.LLM_DAILY_BUDGET_USD = '0.05';
            const tokens = 4000; // ~$0.048 at $12/1M for openai
            const first = cg.admit('openai', tokens);
            if (!first.admitted) throw new Error('first call refused: ' + first.reason);
            const second = cg.admit('openai', tokens);
            if (second.admitted) throw new Error('second call passed a budget already spent');
            if (second.reason !== 'aggregate-budget-exceeded') throw new Error(second.reason);
        });
    },
});

tests.push({
    name: 'a per-provider ceiling blocks only that provider',
    run: async () => {
        await withLedger(async (cg) => {
            process.env.LLM_DAILY_BUDGET_USD = '10';
            process.env.LLM_PROVIDER_DAILY_BUDGET_USD = '0.02';
            const expensive = cg.admit('anthropic', 4000);
            if (expensive.admitted) throw new Error('provider ceiling ignored');
            if (expensive.reason !== 'provider-budget-exceeded') throw new Error(expensive.reason);
            const cheap = cg.admit('groq', 4000);
            if (!cheap.admitted) throw new Error('a different provider was blocked: ' + cheap.reason);
        });
    },
});

tests.push({
    name: 'an unreadable ledger fails closed instead of starting from zero',
    run: async () => {
        await withLedger(async (cg, file, fs) => {
            fs.writeFileSync(file, '{ this is not json');
            const decision = cg.admit('openai', 1000);
            if (decision.admitted) throw new Error('spent against a corrupt ledger');
            if (decision.reason !== 'ledger-unreadable') throw new Error(decision.reason);
            if (!cg.isBudgetExceeded('openai')) throw new Error('budget check ignored an unreadable ledger');
        });
    },
});

tests.push({
    name: 'a ledger from another day does not block today',
    run: async () => {
        await withLedger(async (cg, file, fs) => {
            fs.writeFileSync(file, JSON.stringify({ date: '2000-01-01', providers: { openai: { tokens: 9e9, costUSD: 999, requests: 1 } } }));
            process.env.LLM_DAILY_BUDGET_USD = '1';
            const decision = cg.admit('openai', 1000);
            if (!decision.admitted) throw new Error('yesterday\'s spend blocked today: ' + decision.reason);
            const totals = cg.getDailyTotals();
            if (totals.costUSD > 0.1) throw new Error('yesterday\'s totals carried into today');
        });
    },
});

tests.push({
    name: 'the ledger is written atomically with an explicit opt-out honoured',
    run: async () => {
        await withLedger(async (cg, file, fs) => {
            process.env.LLM_DAILY_BUDGET_USD = '0';
            const decision = cg.admit('openai', 1_000_000);
            if (!decision.admitted) throw new Error('a zero budget should mean no budget: ' + decision.reason);
            const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!onDisk.providers.openai) throw new Error('ledger not written');
            const pathMod = await import('node:path');
            const siblings = fs.readdirSync(pathMod.dirname(file));
            if (siblings.some((f) => f.endsWith('.tmp'))) throw new Error('temp file left behind');
        });
    },
});

tests.push({
    name: 'the extractor admits every call through the ledger',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/services/llmExtractor.ts', 'utf8');
        if (!/admit\(activeConfig\.provider/.test(source)) throw new Error('extraction does not reserve budget');
        if (!/!admission\.admitted/.test(source)) throw new Error('a refused admission still proceeds');
    },
});

export default tests;
