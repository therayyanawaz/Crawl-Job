/**
 * tests/w19w21.spec.js
 *
 * W19: JSON-LD @graph parsing, SERP hydration and paid-request admission.
 * W21: the reverse ATS scan uses the shared eligibility rules.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tests = [];

const LONG_TEXT = "This role owns the data platform and works with the ingestion team every day. ".repeat(3);

function jsonLdPage(postings) {
    return `<html><head><script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@graph": [
            { "@type": "Organization", name: "Acme" },
            { "@type": "ItemList", itemListElement: [] },
            ...postings
        ]
    })}</script></head><body>page</body></html>`;
}

function jobPosting(overrides = {}) {
    return {
        "@type": "JobPosting",
        title: "Backend Engineer",
        url: "https://acme.com/jobs/backend-1",
        description: `<p>${LONG_TEXT}</p>`,
        hiringOrganization: { "@type": "Organization", name: "Acme" },
        jobLocation: {
            "@type": "Place",
            address: { addressLocality: "Bengaluru", addressRegion: "KA", addressCountry: "IN" }
        },
        datePosted: "2026-11-02T00:00:00Z",
        employmentType: ["FULL_TIME"],
        baseSalary: {
            "@type": "MonetaryAmount",
            currency: "INR",
            value: { "@type": "QuantitativeValue", minValue: 50000, maxValue: 60000, unitText: "MONTH" }
        },
        directApply: true,
        ...overrides
    };
}

function withEnv(vars, fn) {
    const previous = {};
    for (const key of Object.keys(vars)) {
        previous[key] = process.env[key];
        if (vars[key] === undefined) delete process.env[key];
        else process.env[key] = vars[key];
    }

    return Promise.resolve()
        .then(fn)
        .finally(() => {
            for (const key of Object.keys(vars)) {
                if (previous[key] === undefined) delete process.env[key];
                else process.env[key] = previous[key];
            }
        });
}

/** A fresh admission state directory per test. */
function admissionDir() {
    return mkdtempSync(join(tmpdir(), "paid-admission-"));
}

tests.push({
    name: "JSON-LD @graph is followed and a MonetaryAmount is annualised with its own currency",
    run: async () => {
        const { findJobPostings, jobPostingToRawListing } = await import("../dist/sources/jsonLd.js");

        // A graph inside a graph: the posting lives two levels down.
        const document = {
            "@graph": [
                { "@type": "Organization", name: "Acme" },
                { "@type": "ItemList", "@graph": [jobPosting()] }
            ]
        };

        const postings = findJobPostings(document);
        if (postings.length !== 1) throw new Error(`expected 1 nested posting, got ${postings.length}`);

        const listing = jobPostingToRawListing(postings[0], { source: "serper_api" });
        if (!listing) throw new Error("posting not converted");
        if (listing.company !== "Acme") throw new Error(`company: ${listing.company}`);
        if (listing.location !== "Bengaluru, KA, IN") throw new Error(`location: ${listing.location}`);
        if (listing.compensation?.currency !== "INR") throw new Error("currency lost");
        if (listing.compensation?.annualMin !== 600000) throw new Error(`annualMin: ${listing.compensation?.annualMin}`);
        if (listing.compensation?.annualMax !== 720000) throw new Error(`annualMax: ${listing.compensation?.annualMax}`);
        if (listing.jobType !== "Full-time") throw new Error(`jobType: ${listing.jobType}`);
        if (listing.url !== "https://acme.com/jobs/backend-1") throw new Error(`url: ${listing.url}`);
        if (listing.descriptionFormat !== "html") throw new Error("description format lost");
    }
});

tests.push({
    name: "a boolean directApply never becomes a URL, and an array jobLocation keeps every place",
    run: async () => {
        const { jobPostingToRawListing } = await import("../dist/sources/jsonLd.js");

        const noUrl = jobPostingToRawListing(jobPosting({ url: undefined }), { source: "test" });
        if (noUrl !== null) throw new Error("a posting without a URL was invented");

        const arrayLocation = jobPostingToRawListing(
            jobPosting({
                jobLocation: [
                    { address: { addressLocality: "Pune", addressCountry: "IN" } },
                    { address: { addressLocality: "Remote", addressCountry: "IN" } }
                ],
                jobLocationType: "TELECOMMUTE"
            }),
            { source: "test" }
        );

        if (!arrayLocation) throw new Error("array jobLocation rejected");
        if (arrayLocation.locations.length !== 2) throw new Error("a jobLocation was dropped");
        if (arrayLocation.remoteMode !== "remote") throw new Error("telecommute not marked remote");
    }
});

tests.push({
    name: "invalid JSON-LD contributes nothing instead of throwing",
    run: async () => {
        const { parseJsonLdScripts } = await import("../dist/sources/jsonLd.js");
        const postings = parseJsonLdScripts(['{"@type": "JobPosting", oops}', "", "[]"]);
        if (postings.length !== 0) throw new Error("invalid JSON produced postings");
    }
});

tests.push({
    name: "SERP candidates are hydrated from real structured data and unhydrated pages are reported",
    run: async () => {
        const { hydrateSerpCandidates } = await import("../dist/sources/serpHydration.js");

        const pages = {
            "https://acme.com/jobs/backend-1": jsonLdPage([jobPosting()]),
            "https://acme.com/blog/hiring": "<html><body>a blog post</body></html>"
        };

        const outcome = await hydrateSerpCandidates(
            [
                { title: "Backend Engineer", company: "", description: "", url: "https://acme.com/jobs/backend-1", source: "serper_api" },
                { title: "Blog", company: "", description: "", url: "https://acme.com/blog/hiring", source: "serper_api" }
            ],
            { max: 5, concurrency: 2, loadHtml: async (url) => pages[url] }
        );

        if (outcome.attempted !== 2) throw new Error(`attempted: ${outcome.attempted}`);
        if (outcome.hydrated.length !== 1) throw new Error(`hydrated: ${outcome.hydrated.length}`);
        if (outcome.failed.length !== 1) throw new Error(`failed: ${outcome.failed.length}`);
        if (outcome.hydrated[0].company !== "Acme") throw new Error("hydrated company missing");
        if (outcome.hydrated[0].source !== "serper_api") throw new Error("source not preserved");
        if (outcome.hydrated[0].description.length < 80) throw new Error("hydrated description missing");
        if (!outcome.failed[0].reason.includes("no JobPosting")) throw new Error(outcome.failed[0].reason);
    }
});

tests.push({
    name: "hydration respects its cap",
    run: async () => {
        const { hydrateSerpCandidates } = await import("../dist/sources/serpHydration.js");
        let loads = 0;

        const outcome = await hydrateSerpCandidates(
            Array.from({ length: 10 }, (_, index) => ({
                title: `Job ${index}`,
                company: "",
                description: "",
                url: `https://acme.com/jobs/${index}`,
                source: "serper_api"
            })),
            { max: 3, concurrency: 2, loadHtml: async () => { loads += 1; return "<html></html>"; } }
        );

        if (outcome.attempted !== 3) throw new Error(`attempted: ${outcome.attempted}`);
        if (loads !== 3) throw new Error(`loads: ${loads}`);
    }
});

tests.push({
    name: "paid admission enforces the daily request budget, fails closed and keeps the ledger",
    run: async () => {
        const dir = admissionDir();
        await withEnv(
            {
                PAID_ADMISSION_STATE_DIR: dir,
                PAID_SEARCH_DAILY_REQUEST_BUDGET: "2",
                PAID_SEARCH_DAILY_COST_USD: undefined,
                SERPER_COST_PER_REQUEST_USD: "0.001"
            },
            async () => {
                const { reservePaidRequest, readPaidAdmissionState } = await import("../dist/utils/paidAdmission.js");

                const first = await reservePaidRequest("serper");
                const second = await reservePaidRequest("serper");
                if (!first.ok || !second.ok) throw new Error("a request inside the budget was denied");

                const third = await reservePaidRequest("serper");
                if (third.ok) throw new Error("the budget was exceeded");
                if (third.code !== "budget_exceeded") throw new Error(`code: ${third.code}`);

                const state = readPaidAdmissionState();
                if (state.serper?.requests !== 2) throw new Error(`requests recorded: ${state.serper?.requests}`);
            }
        );
    }
});

tests.push({
    name: "a JSearch reservation cannot overwrite Serper spend for the same day",
    run: async () => {
        const dir = admissionDir();
        await withEnv(
            {
                PAID_ADMISSION_STATE_DIR: dir,
                PAID_SEARCH_DAILY_REQUEST_BUDGET: undefined,
                PAID_SEARCH_DAILY_COST_USD: "10",
                SERPER_COST_PER_REQUEST_USD: "0.5",
                JSEARCH_COST_PER_REQUEST_USD: "0.25"
            },
            async () => {
                const { reservePaidRequest, readPaidAdmissionState } = await import("../dist/utils/paidAdmission.js");

                const serper = await reservePaidRequest("serper");
                if (!serper.ok) throw new Error("serper reservation denied");
                const jsearch = await reservePaidRequest("jsearch");
                if (!jsearch.ok) throw new Error("jsearch reservation denied");

                const state = readPaidAdmissionState();
                if (state.serper?.estimatedCostUSD !== 0.5) throw new Error("serper spend was erased");
                if (state.jsearch?.estimatedCostUSD !== 0.25) throw new Error("jsearch spend missing");
            }
        );
    }
});

tests.push({
    name: "an invalid budget or a corrupt ledger denies paid requests instead of allowing them",
    run: async () => {
        const dir = admissionDir();
        await withEnv(
            {
                PAID_ADMISSION_STATE_DIR: dir,
                PAID_SEARCH_DAILY_REQUEST_BUDGET: "abc",
                PAID_SEARCH_DAILY_COST_USD: undefined
            },
            async () => {
                const { reservePaidRequest } = await import("../dist/utils/paidAdmission.js");
                const result = await reservePaidRequest("serper");
                if (result.ok) throw new Error("an invalid budget was accepted");
                if (result.code !== "misconfigured") throw new Error(`code: ${result.code}`);
            }
        );

        const corruptDir = admissionDir();
        writeFileSync(join(corruptDir, "paid-admission.json"), "{not json", "utf-8");

        await withEnv(
            { PAID_ADMISSION_STATE_DIR: corruptDir, PAID_SEARCH_DAILY_REQUEST_BUDGET: undefined },
            async () => {
                const { reservePaidRequest } = await import("../dist/utils/paidAdmission.js");
                const result = await reservePaidRequest("jsearch");
                if (result.ok) throw new Error("a corrupt ledger was ignored");
                if (result.code !== "corrupt_ledger") throw new Error(`code: ${result.code}`);
            }
        );
    }
});

tests.push({
    name: "Serper sends no request when admission denies it",
    run: async () => {
        const dir = admissionDir();
        const previousKey = process.env.SERPER_API_KEY;

        await withEnv(
            {
                PAID_ADMISSION_STATE_DIR: dir,
                PAID_SEARCH_DAILY_REQUEST_BUDGET: "1",
                PAID_SEARCH_DAILY_COST_USD: undefined,
                SERPER_API_KEY: "test-key"
            },
            async () => {
                const { reservePaidRequest } = await import("../dist/utils/paidAdmission.js");
                const { fetchSerperJobs } = await import("../dist/sources/serperApi.js");

                const used = await reservePaidRequest("serper");
                if (!used.ok) throw new Error("first reservation denied");

                let fetchCalls = 0;
                const realFetch = globalThis.fetch;
                globalThis.fetch = async () => {
                    fetchCalls += 1;
                    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
                };

                try {
                    const result = await fetchSerperJobs({ keywords: "backend engineer", location: "India" });
                    if (fetchCalls !== 0) throw new Error(`outbound calls: ${fetchCalls}`);
                    if (result.status !== "rate_limited") throw new Error(`status: ${result.status}`);
                    if (!String(result.error).includes("budget")) throw new Error(result.error);
                } finally {
                    globalThis.fetch = realFetch;
                }
            }
        );

        if (previousKey === undefined) delete process.env.SERPER_API_KEY;
        else process.env.SERPER_API_KEY = previousKey;
    }
});

tests.push({
    name: "Serper hydrates a candidate page before reporting it as a usable job",
    run: async () => {
        const dir = admissionDir();
        const previousKey = process.env.SERPER_API_KEY;

        await withEnv(
            {
                PAID_ADMISSION_STATE_DIR: dir,
                PAID_SEARCH_DAILY_REQUEST_BUDGET: undefined,
                PAID_SEARCH_DAILY_COST_USD: undefined,
                SERPER_API_KEY: "test-key"
            },
            async () => {
                const { fetchSerperJobs } = await import("../dist/sources/serperApi.js");
                const realFetch = globalThis.fetch;

                globalThis.fetch = async (input) => {
                    const url = String(input);
                    if (url.includes("google.serper.dev")) {
                        return new Response(
                            JSON.stringify({
                                organic: [
                                    {
                                        title: "Backend Engineer at Acme",
                                        link: "https://acme.com/jobs/backend-1",
                                        snippet: "Apply now"
                                    }
                                ]
                            }),
                            { status: 200, headers: { "content-type": "application/json" } }
                        );
                    }

                    return new Response(jsonLdPage([jobPosting()]), {
                        status: 200,
                        headers: { "content-type": "text/html" }
                    });
                };

                try {
                    const result = await fetchSerperJobs({ keywords: "backend engineer", location: "India" });
                    if (result.status !== "completed") throw new Error(`status: ${result.status}`);
                    if (result.jobs.length !== 1) throw new Error(`jobs: ${result.jobs.length}`);
                    if (result.jobs[0].company !== "Acme") throw new Error("company not hydrated");
                    if (result.jobs[0].description.length < 80) throw new Error("description not hydrated");
                    if (result.jobs[0].platformJobId !== undefined && typeof result.jobs[0].platformJobId !== "string") {
                        throw new Error("identifier was not a string");
                    }
                } finally {
                    globalThis.fetch = realFetch;
                }
            }
        );

        if (previousKey === undefined) delete process.env.SERPER_API_KEY;
        else process.env.SERPER_API_KEY = previousKey;
    }
});

tests.push({
    name: "the reverse ATS scan rejects Remote-US-only and International Sales with the shared rules",
    run: async () => {
        const { offerEligibility } = await import("../dist/utils/reverseAtsScanner.js");

        const config = {
            tracked_companies: [],
            search_queries: [],
            filters: {
                title_filter: { positive: ["intern", "engineer"], negative: [] },
                location_filter: {
                    allow: ["India", "Bangalore", "Bengaluru"],
                    always_allow: ["Remote"],
                    block: ["United States", "US only", "USA"]
                }
            }
        };

        const usOnly = offerEligibility(
            { title: "Backend Engineer", location: "Remote - United States only", url: "https://x.test/1", source: "test" },
            config
        );
        if (usOnly.passed) throw new Error("Remote-US-only passed the scan filter");

        const sales = offerEligibility(
            { title: "International Sales Consultant", location: "Bengaluru, India", url: "https://x.test/2", source: "test" },
            config
        );
        if (sales.passed) throw new Error("International Sales matched the intern keyword");

        const good = offerEligibility(
            { title: "Backend Intern", location: "Bengaluru, India", url: "https://x.test/3", source: "test" },
            config
        );
        if (!good.passed) throw new Error(`a valid internship was rejected: ${good.reason}`);
    }
});

export default tests;
