/**
 * tests/resolution.spec.js
 *
 * W16: one provider resolution. Detection output must survive, a display name
 * must not select an aggregate feed, and unsupported/ambiguous/misconfigured
 * entries must be distinguishable from a provider that returned zero jobs.
 */

const tests = [];
const providersPromise = (async () => {
    const { loadProviders, resetProviderCache } = await import("../dist/providers/index.js");
    resetProviderCache();
    return loadProviders();
})();

function expectResolved(resolution) {
    if (resolution.outcome !== "resolved") {
        throw new Error(`expected resolved, got ${resolution.outcome}: ${resolution.reason ?? ""}`);
    }
    return resolution;
}

tests.push({
    name: "detection output survives: careers-URL-only Workday resolves with a CXS api",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = expectResolved(
            resolveProviderEntry(
                { name: "Stripe", careers_url: "https://stripe.wd1.myworkdayjobs.com/stripe" },
                await providersPromise
            )
        );
        if (resolution.provider.id !== "workday") throw new Error(`got ${resolution.provider.id}`);
        if (!String(resolution.entry.api).includes("/wday/cxs/")) throw new Error("detected api missing");
        if (resolution.entry.workdaySite !== "stripe") throw new Error("detected site missing");
    }
});

tests.push({
    name: "detection output survives: careers-URL-only Workable resolves with a slug",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = expectResolved(
            resolveProviderEntry(
                { name: "Coinbase", careers_url: "https://apply.workable.com/coinbase" },
                await providersPromise
            )
        );
        if (resolution.entry.workableSlug !== "coinbase") throw new Error("workableSlug missing");
    }
});

tests.push({
    name: "an explicit provider also receives its detection fields",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = expectResolved(
            resolveProviderEntry(
                {
                    name: "Coinbase",
                    provider: "workable",
                    careers_url: "https://apply.workable.com/coinbase"
                },
                await providersPromise
            )
        );
        if (resolution.entry.workableSlug !== "coinbase") throw new Error("explicit detect() output dropped");
    }
});

tests.push({
    name: "a company named Remote Tools with a Workable URL does not select RemoteOK",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = expectResolved(
            resolveProviderEntry(
                { name: "Remote Tools", careers_url: "https://apply.workable.com/remote-tools" },
                await providersPromise
            )
        );
        if (resolution.provider.id !== "workable") throw new Error(`got ${resolution.provider.id}`);
    }
});

tests.push({
    name: "an IBM-like display name does not hijack another source",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = expectResolved(
            resolveProviderEntry(
                { name: "IBM Technologies India", careers_url: "https://boards.greenhouse.io/ibmtech" },
                await providersPromise
            )
        );
        if (resolution.provider.id !== "greenhouse") throw new Error(`got ${resolution.provider.id}`);
    }
});

tests.push({
    name: "an aggregate feed is explicit-only",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = resolveProviderEntry({ name: "Remote Rockets" }, await providersPromise);
        if (resolution.outcome !== "unsupported") throw new Error(`got ${resolution.outcome}`);
    }
});

tests.push({
    name: "an unknown explicit provider is misconfigured, not unsupported",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = resolveProviderEntry(
            { name: "Acme", provider: "not-a-provider" },
            await providersPromise
        );
        if (resolution.outcome !== "misconfigured") throw new Error(`got ${resolution.outcome}`);
        if (!resolution.reason.includes("not-a-provider")) throw new Error(resolution.reason);
    }
});

tests.push({
    name: "a non-HTTP careers URL is refused before any fetch",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const resolution = resolveProviderEntry(
            { name: "Acme", careers_url: "file:///etc/passwd" },
            await providersPromise
        );
        if (resolution.outcome !== "misconfigured") throw new Error(`got ${resolution.outcome}`);
    }
});

tests.push({
    name: "two claiming providers produce ambiguous, and the caller entry is not mutated",
    run: async () => {
        const { resolveProviderEntry } = await import("../dist/providers/index.js");
        const alpha = { id: "alpha", fetch: async () => [], detect: (entry) => ({ ...entry, alpha: true }) };
        const beta = { id: "beta", fetch: async () => [], detect: (entry) => ({ ...entry, beta: true }) };

        const entry = { name: "Shared", careers_url: "https://example.com/jobs" };
        const resolution = resolveProviderEntry(entry, [alpha, beta]);

        if (resolution.outcome !== "ambiguous") throw new Error(`got ${resolution.outcome}`);
        if (resolution.candidates.join(",") !== "alpha,beta") throw new Error(resolution.candidates.join(","));
        if (entry.alpha !== undefined || entry.beta !== undefined) throw new Error("caller entry mutated");
    }
});

tests.push({
    name: "an injected provider receives the entry its detect() returned",
    run: async () => {
        const { fetchEntryResult } = await import("../dist/providers/index.js");
        let seenEntry = null;
        const fake = {
            id: "fake-ats",
            detect: (entry) => ({ ...entry, api: "https://api.example.com/v1/jobs" }),
            fetch: async (entry) => {
                seenEntry = entry;
                return [];
            }
        };

        const result = await fetchEntryResult(
            { name: "Example", careers_url: "https://example.com/careers" },
            fake
        );

        if (result.resolution.outcome !== "resolved") throw new Error("injected resolution failed");
        if (!seenEntry || seenEntry.api !== "https://api.example.com/v1/jobs") {
            throw new Error("fetch did not receive the detected entry");
        }
    }
});

tests.push({
    name: "normalizeProviderEntry trims fields and reports a missing name",
    run: async () => {
        const { normalizeProviderEntry } = await import("../dist/providers/index.js");
        const normalized = normalizeProviderEntry({
            name: "  Acme  ",
            careers_url: "  https://boards.greenhouse.io/acme  "
        });

        if (normalized.name !== "Acme") throw new Error("name not trimmed");
        if (normalized.careers_url !== "https://boards.greenhouse.io/acme") throw new Error("url not trimmed");

        let threw = false;
        try {
            normalizeProviderEntry({ name: "   " });
        } catch {
            threw = true;
        }
        if (!threw) throw new Error("empty name accepted");
    }
});

tests.push({
    name: "provider order is deterministic across loads",
    run: async () => {
        const { loadProviders, resetProviderCache } = await import("../dist/providers/index.js");
        resetProviderCache();
        const first = (await loadProviders()).map((provider) => provider.id);
        resetProviderCache();
        const second = (await loadProviders()).map((provider) => provider.id);

        if (first.join(",") !== second.join(",")) throw new Error("provider order changed");
    }
});

export default tests;
