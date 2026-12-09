/**
 * tests/eligibility.spec.js
 *
 * W21: shared eligibility and compensation, and W19: SERP hits are leads, not
 * usable jobs.
 */

const tests = [];

function configWith(filters) {
    return { filters, companies: [] };
}

tests.push({
    name: "LPA and monthly salary strings compare correctly with an annual INR threshold",
    run: async () => {
        const { runFilterPipeline } = await import("../dist/utils/filterPipeline.js");
        const config = configWith({ salary_filter: { min: 300000, max: 1200000, currency: "INR" } });

        const lpaRange = runFilterPipeline({ title: "Engineer", salary: "₹5–8 LPA" }, config);
        if (!lpaRange.passed) throw new Error(`₹5–8 LPA rejected: ${lpaRange.reason}`);

        const monthly = runFilterPipeline({ title: "Engineer", salary: "₹40,000/month" }, config);
        if (!monthly.passed) throw new Error(`₹40,000/month rejected: ${monthly.reason}`);

        const low = runFilterPipeline({ title: "Engineer", salary: "₹2 LPA" }, config);
        if (low.passed) throw new Error("₹2 LPA accepted below the INR threshold");

        const decimal = runFilterPipeline({ title: "Engineer", salary: "₹4.5 LPA" }, config);
        if (!decimal.passed) throw new Error(`₹4.5 LPA rejected: ${decimal.reason}`);
    }
});

tests.push({
    name: "an unmatched currency or unknown salary is not invented into a verdict",
    run: async () => {
        const { runFilterPipeline } = await import("../dist/utils/filterPipeline.js");
        const config = configWith({ salary_filter: { min: 800000, max: 2000000, currency: "INR" } });

        const usd = runFilterPipeline({ title: "Engineer", salary: "$80,000/year" }, config);
        if (!usd.passed) throw new Error("a USD salary was compared with an INR threshold");

        const unknown = runFilterPipeline({ title: "Engineer", salary: "Competitive" }, config);
        if (!unknown.passed) throw new Error("an unparseable salary was rejected");
    }
});

tests.push({
    name: "intern matches a word, not the start of a longer word",
    run: async () => {
        const { runFilterPipeline } = await import("../dist/utils/filterPipeline.js");
        const config = configWith({ title_filter: { positive: ["intern"], negative: [] } });

        const sales = runFilterPipeline({ title: "International Sales Consultant" }, config);
        if (sales.passed) throw new Error("International Sales matched the keyword intern");

        const internalTools = runFilterPipeline({ title: "Internal Tools Engineer" }, config);
        if (internalTools.passed) throw new Error("Internal matched the keyword intern");

        const real = runFilterPipeline({ title: "Marketing Intern" }, config);
        if (!real.passed) throw new Error(`a real internship was rejected: ${real.reason}`);
    }
});

tests.push({
    name: "Remote - United States only fails an India-eligible candidate even with always_allow Remote",
    run: async () => {
        const { runFilterPipeline } = await import("../dist/utils/filterPipeline.js");
        const config = configWith({
            location_filter: {
                allow: ["India", "Bangalore", "Bengaluru"],
                always_allow: ["Remote"],
                block: ["United States", "US only", "USA"]
            }
        });

        const usOnly = runFilterPipeline({ title: "Engineer", location: "Remote - United States only" }, config);
        if (usOnly.passed) throw new Error("Remote-US-only passed the United States block");

        const globalRemote = runFilterPipeline({ title: "Engineer", location: "Remote" }, config);
        if (!globalRemote.passed) throw new Error(`plain Remote was rejected: ${globalRemote.reason}`);

        const indiaRemote = runFilterPipeline({ title: "Engineer", location: "Remote - India" }, config);
        if (!indiaRemote.passed) throw new Error("Remote - India was rejected");
    }
});

tests.push({
    name: "an unknown location passes with an explicit reason instead of a silent verdict",
    run: async () => {
        const { runFilterPipeline } = await import("../dist/utils/filterPipeline.js");
        const config = configWith({ location_filter: { allow: ["India"] } });
        const result = runFilterPipeline({ title: "Engineer" }, config);

        if (!result.passed) throw new Error("an unknown location was rejected");
        if (!String(result.reason ?? "").includes("unknown")) throw new Error("no unknown-location reason");
    }
});

tests.push({
    name: "SERP hubs and blogs are recognised as generic pages",
    run: async () => {
        const { isGenericSerpUrl } = await import("../dist/sources/serperApi.js");

        const generic = [
            "https://acme.com/careers",
            "https://acme.com/jobs",
            "https://medium.com/@someone/how-to-get-a-job",
            "https://www.linkedin.com/company/acme",
            "https://acme.com/"
        ];
        for (const url of generic) {
            if (!isGenericSerpUrl(url)) throw new Error(`accepted generic page ${url}`);
        }

        const details = [
            "https://boards.greenhouse.io/acme/jobs/4567",
            "https://acme.com/careers/backend-engineer-1234"
        ];
        for (const url of details) {
            if (isGenericSerpUrl(url)) throw new Error(`rejected a job detail ${url}`);
        }
    }
});

tests.push({
    name: "a SERP hit is a lead: generic pages are dropped and only hydrated pages become jobs",
    run: async () => {
        const previousKey = process.env.SERPER_API_KEY;
        const realFetch = globalThis.fetch;
        process.env.SERPER_API_KEY = "test-key";

        try {
            const { fetchSerperJobs } = await import("../dist/sources/serperApi.js");
            const page = `<html><head><script type="application/ld+json">${JSON.stringify({
                "@type": "JobPosting",
                title: "Backend Engineer",
                url: "https://acme.com/careers/backend-engineer-1234",
                description: "x".repeat(200),
                hiringOrganization: { name: "Acme" },
                jobLocation: { address: { addressLocality: "Bengaluru", addressCountry: "IN" } }
            })}</script></head></html>`;

            globalThis.fetch = async (input) => {
                const url = String(input);
                if (url.includes("google.serper.dev")) {
                    return new Response(
                        JSON.stringify({
                            organic: [
                                {
                                    title: "Backend Engineer at Acme",
                                    link: "https://acme.com/careers/backend-engineer-1234",
                                    snippet: "Apply now"
                                },
                                { title: "Top 10 job boards", link: "https://acme.com/careers", snippet: "Hub" }
                            ]
                        }),
                        { status: 200, headers: { "content-type": "application/json" } }
                    );
                }

                return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
            };

            const result = await fetchSerperJobs({ keywords: "backend engineer", location: "India" });
            if (result.status !== "completed") throw new Error(`status: ${result.status}`);
            if (result.jobs.length !== 1) throw new Error(`expected 1 hydrated job, got ${result.jobs.length}`);
            if (result.jobs[0].company !== "Acme") throw new Error("the page company was not read");
            if (result.jobs[0].description === "Apply now") throw new Error("a snippet became a description");
            if (!result.jobs[0].description.startsWith("xxx")) throw new Error("the page description was not read");
        } finally {
            globalThis.fetch = realFetch;
            if (previousKey === undefined) delete process.env.SERPER_API_KEY;
            else process.env.SERPER_API_KEY = previousKey;
        }
    }
});

export default tests;
