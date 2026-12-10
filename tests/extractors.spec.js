/**
 * tests/extractors.spec.js
 *
 * W20: browser extractors report zero, blocked, drift and partial outcomes
 * instead of silently returning nothing. Pages are fake Playwright objects, so
 * no browser and no network are used.
 */

const tests = [];

function fakePage(options = {}) {
    const {
        title = "",
        url = "https://example.test/",
        body = "",
        html = "",
        text = {},
        counts = {},
        visible = {},
        hrefs = [],
        attrs = {},
        pageAttributes = {}
    } = options;

    const locator = (selector) => {
        const self = {
            first: () => self,
            nth: () => self,
            innerText: async () => text[selector] ?? "",
            count: async () => counts[selector] ?? 0,
            getAttribute: async (name) => attrs[selector]?.[name] ?? null,
            isVisible: async () => visible[selector] ?? false,
            click: async () => {},
            evaluateAll: async () => hrefs,
            locator: (childSelector) => locator(childSelector)
        };
        return self;
    };

    return {
        title: async () => title,
        url: () => url,
        content: async () => html || `<html><body>${body}</body></html>`,
        innerText: async (selector) => (selector === "body" ? body : text[selector] ?? ""),
        waitForSelector: async (selector) => {
            if (selector in text || selector in counts) return {};
            throw new Error(`selector not found: ${selector}`);
        },
        locator,
        getAttribute: async (selector, name) => pageAttributes[selector]?.[name] ?? null,
        waitForTimeout: async () => {},
        waitForLoadState: async () => {},
        evaluate: async () => undefined
    };
}

function fakeContext(page, options = {}) {
    const enqueued = [];
    const logs = [];

    return {
        page,
        request: { url: options.url ?? "https://example.test/", loadedUrl: options.url ?? "https://example.test/" },
        enqueueLinks: async (payload) => {
            const urls = payload.urls ?? [];
            const count = options.enqueueCount ?? urls.length;
            for (let index = 0; index < count; index++) {
                enqueued.push(urls[index] ?? `generated-${index}`);
            }
            return { addedRequests: enqueued.slice(-count).map((url) => ({ url })) };
        },
        addRequests: async (requests) => {
            const urls = (requests ?? []).map((r) => (typeof r === "string" ? r : r.url));
            const count = options.enqueueCount ?? urls.length;
            for (let index = 0; index < count; index++) {
                enqueued.push(urls[index] ?? `generated-${index}`);
            }
            return { addedRequests: enqueued.slice(-count).map((url) => ({ url })) };
        },
        pushData: async () => {},
        log: {
            info: (message) => logs.push(String(message)),
            warning: (message) => logs.push(String(message)),
            debug: () => {},
            error: (message) => logs.push(String(message))
        },
        __enqueued: enqueued,
        __logs: logs
    };
}

const LONG_TEXT = "This role owns the data platform and works with the ingestion team every day. ".repeat(2);

function jsonLdHtml(overrides = {}) {
    return `<html><head><script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "JobPosting",
        title: "Backend Engineer",
        url: "https://in.indeed.com/viewjob?jk=abc123",
        description: `<p>${LONG_TEXT}</p>`,
        hiringOrganization: { name: "Acme" },
        jobLocation: { address: { addressLocality: "Bengaluru", addressCountry: "IN" } },
        datePosted: "2026-11-02T00:00:00Z",
        ...overrides
    })}</script></head><body>posting</body></html>`;
}

const INDEED_HUB = "/jobs examples/indeed-hub";
const INDEED_DETAIL = "/jobs examples/indeed-detail";

tests.push({
    name: "an Indeed CAPTCHA page is blocked, not empty",
    run: async () => {
        const { extractIndeedHub } = await import("../dist/extractors/indeed.js");
        const context = fakeContext(
            fakePage({ title: "Just a moment...", body: "Checking your browser before accessing indeed.com" })
        );

        const outcome = await extractIndeedHub(context);
        if (outcome.kind !== "blocked") throw new Error(`kind: ${outcome.kind}`);
        if (outcome.pageType !== "hub") throw new Error("page type lost");
        if (context.__enqueued.length !== 0) throw new Error("a block page enqueued links");
        if (!outcome.reason) throw new Error("no block reason");
    }
});

tests.push({
    name: "an Indeed search with no results is completed_empty, not drift",
    run: async () => {
        const { extractIndeedHub } = await import("../dist/extractors/indeed.js");
        const { IndeedSelectors } = await import("../dist/config/indeed.js");

        const context = fakeContext(
            fakePage({
                title: "Backend Engineer Jobs",
                body: "No jobs found for this search. Try different keywords.",
                text: { [IndeedSelectors.hub.jobListContainer]: "" },
                counts: { [IndeedSelectors.hub.jobCard]: 0 }
            })
        );

        const outcome = await extractIndeedHub(context);
        if (outcome.kind !== "completed_empty") throw new Error(`kind: ${outcome.kind} (${outcome.reason})`);
        if (!outcome.reason.includes("no results")) throw new Error(outcome.reason);
    }
});

tests.push({
    name: "a changed Indeed layout is drift, not an empty result",
    run: async () => {
        const { extractIndeedHub } = await import("../dist/extractors/indeed.js");
        const context = fakeContext(fakePage({ title: "Indeed", body: "Something new is here" }));

        const outcome = await extractIndeedHub(context);
        if (outcome.kind !== "drift") throw new Error(`kind: ${outcome.kind}`);
        if (!outcome.reason.includes("container missing")) throw new Error(outcome.reason);
    }
});

tests.push({
    name: "the Indeed hub keeps only real detail URLs and counts the rest as skipped",
    run: async () => {
        const { extractIndeedHub } = await import("../dist/extractors/indeed.js");
        const { IndeedSelectors } = await import("../dist/config/indeed.js");

        const context = fakeContext(
            fakePage({
                title: "Backend Engineer Jobs",
                body: "results",
                text: { [IndeedSelectors.hub.jobListContainer]: "" },
                counts: {
                    [IndeedSelectors.hub.jobCard]: 2,
                    [IndeedSelectors.hub.jobLink]: 2
                },
                hrefs: [
                    "https://in.indeed.com/viewjob?jk=abc123",
                    "https://in.indeed.com/jobs?q=backend"
                ]
            })
        );

        const outcome = await extractIndeedHub(context);
        if (outcome.kind !== "completed") throw new Error(`kind: ${outcome.kind}`);
        if (outcome.counts.enqueued !== 1) throw new Error(`enqueued: ${outcome.counts.enqueued}`);
        if (outcome.counts.skipped !== 1) throw new Error(`skipped: ${outcome.counts.skipped}`);
        if (!context.__enqueued.some((url) => url.includes("viewjob"))) throw new Error("detail URL not enqueued");
        if (context.__enqueued.some((url) => url.includes("/jobs?"))) throw new Error("a hub URL was enqueued");
    }
});

tests.push({
    name: "an Indeed detail page is read from structured data before selectors",
    run: async () => {
        const { extractIndeedDetail } = await import("../dist/extractors/indeed.js");
        const context = fakeContext(
            fakePage({ html: jsonLdHtml(), url: "https://in.indeed.com/viewjob?jk=abc123" }),
            { url: "https://in.indeed.com/viewjob?jk=abc123" }
        );

        const outcome = await extractIndeedDetail(context);
        if (outcome.kind !== "completed") throw new Error(`kind: ${outcome.kind}`);
        if (outcome.extraction !== "json-ld") throw new Error(`extraction: ${outcome.extraction}`);
        if (outcome.items.length !== 1) throw new Error("no record");
        if (outcome.items[0].company !== "Acme") throw new Error("company lost");
        if (!outcome.items[0].description.includes("data platform")) throw new Error("description lost");
    }
});

tests.push({
    name: "an Indeed detail page with a changed layout is drift with one skipped record",
    run: async () => {
        const { extractIndeedDetail } = await import("../dist/extractors/indeed.js");
        const context = fakeContext(
            fakePage({ title: "Posting", body: "page without the expected selectors" }),
            { url: "https://in.indeed.com/viewjob?jk=abc123" }
        );

        const outcome = await extractIndeedDetail(context);
        if (outcome.kind !== "drift") throw new Error(`kind: ${outcome.kind}`);
        if (outcome.counts.skipped !== 1) throw new Error(`skipped: ${outcome.counts.skipped}`);
        if (outcome.items.length !== 0) throw new Error("a partial record was reported as complete");
    }
});

tests.push({
    name: "a LinkedIn authwall is blocked and enqueues nothing",
    run: async () => {
        const { extractLinkedInHub } = await import("../dist/extractors/linkedin.js");
        const context = fakeContext(
            fakePage({ title: "Sign in to LinkedIn", body: "Authwall" }),
            { url: "https://www.linkedin.com/jobs/search/?keywords=engineer" }
        );

        const outcome = await extractLinkedInHub(context);
        if (outcome.kind !== "blocked") throw new Error(`kind: ${outcome.kind}`);
        if (context.__enqueued.length !== 0) throw new Error("links were enqueued from an authwall");
    }
});

tests.push({
    name: "LinkedIn cards without a job id produce a partial outcome",
    run: async () => {
        const { extractLinkedInHub } = await import("../dist/extractors/linkedin.js");
        const { LinkedInSelectors } = await import("../dist/config/linkedin.js");

        const context = fakeContext(
            fakePage({
                title: "Jobs",
                body: "results",
                text: { [LinkedInSelectors.hub.jobListContainer]: "" },
                counts: { [LinkedInSelectors.hub.jobCard]: 3 },
                attrs: {}
            }),
            { url: "https://www.linkedin.com/jobs/search/?keywords=engineer" }
        );

        const outcome = await extractLinkedInHub(context);
        if (outcome.kind !== "partial") throw new Error(`kind: ${outcome.kind}`);
        if (outcome.counts.cards !== 3) throw new Error(`cards: ${outcome.counts.cards}`);
        if (outcome.counts.skipped !== 3) throw new Error(`skipped: ${outcome.counts.skipped}`);
        if (!outcome.reason.includes("job id")) throw new Error(outcome.reason);
    }
});

tests.push({
    name: "Cloudflare on Wellfound is blocked and only posting links are kept",
    run: async () => {
        const { extractWellfoundHub, isWellfoundDetailUrl } = await import("../dist/extractors/wellfound.js");

        const blocked = await extractWellfoundHub(
            fakeContext(fakePage({ title: "Just a moment...", body: "Checking your browser" }))
        );
        if (blocked.kind !== "blocked") throw new Error(`blocked kind: ${blocked.kind}`);

        if (isWellfoundDetailUrl("https://wellfound.com/jobs")) throw new Error("a hub link was accepted");
        if (!isWellfoundDetailUrl("https://wellfound.com/jobs/12345-backend-engineer")) {
            throw new Error("a posting link was rejected");
        }

        const context = fakeContext(
            fakePage({
                title: "Jobs",
                body: "results",
                hrefs: ["https://wellfound.com/jobs", "https://wellfound.com/jobs/12345-backend-engineer"]
            })
        );
        const outcome = await extractWellfoundHub(context);
        if (outcome.kind !== "completed") throw new Error(`kind: ${outcome.kind}`);
        if (context.__enqueued.length !== 1) throw new Error(`enqueued: ${context.__enqueued.length}`);
    }
});

tests.push({
    name: "a closed Foundit posting is completed_empty, not drift",
    run: async () => {
        const { extractFounditDetail } = await import("../dist/extractors/foundit.js");
        const context = fakeContext(
            fakePage({
                title: "Job expired",
                body: "This job is no longer available or accepting applications."
            })
        );

        const outcome = await extractFounditDetail(context);
        if (outcome.kind !== "completed_empty") throw new Error(`kind: ${outcome.kind}`);
        if (!outcome.reason.includes("closed")) throw new Error(outcome.reason);
    }
});

tests.push({
    name: "a Cutshort hub with cards but no usable links is partial",
    run: async () => {
        const { extractCutshortHub } = await import("../dist/extractors/cutshort.js");
        const { CutshortSelectors } = await import("../dist/config/cutshort.js");

        const context = fakeContext(
            fakePage({
                title: "Cutshort",
                body: "results",
                text: { [CutshortSelectors.hub.jobCard]: "" },
                counts: { [CutshortSelectors.hub.jobCard]: 4 }
            }),
            { enqueueCount: 0 }
        );

        const outcome = await extractCutshortHub(context);
        if (outcome.kind !== "partial") throw new Error(`kind: ${outcome.kind}`);
        if (outcome.counts.cards !== 4) throw new Error(`cards: ${outcome.counts.cards}`);
        if (outcome.counts.skipped !== 4) throw new Error(`skipped: ${outcome.counts.skipped}`);
    }
});

tests.push({
    name: "page outcomes are accounted per run and per source",
    run: async () => {
        const { recordPageOutcome, getPageOutcomeSummary, resetPageOutcomes } = await import(
            "../dist/utils/pageOutcomes.js"
        );

        resetPageOutcomes();
        recordPageOutcome({ kind: "blocked", source: "indeed", pageType: "hub", url: "https://x/1", reason: "captcha", counts: { cards: 0, enqueued: 0, extracted: 0, skipped: 0 } });
        recordPageOutcome({ kind: "completed_empty", source: "indeed", pageType: "hub", url: "https://x/2", counts: { cards: 0, enqueued: 0, extracted: 0, skipped: 0 } });
        recordPageOutcome({ kind: "drift", source: "linkedin", pageType: "detail", url: "https://x/3", reason: "layout", counts: { cards: 0, enqueued: 0, extracted: 0, skipped: 1 } });

        const summary = getPageOutcomeSummary();
        if (summary.pages !== 3) throw new Error(`pages: ${summary.pages}`);
        if (summary.byKind.blocked !== 1) throw new Error("blocked not counted");
        if (summary.byKind.drift !== 1) throw new Error("drift not counted");
        if (summary.bySource.linkedin.drift !== 1) throw new Error("per-source count lost");
        if (summary.skippedRecords !== 1) throw new Error(`skipped: ${summary.skippedRecords}`);
        if (summary.lastOutcomes.length !== 3) throw new Error("outcome trail missing");

        resetPageOutcomes();
        if (getPageOutcomeSummary().pages !== 0) throw new Error("reset failed");
    }
});

export default tests;
