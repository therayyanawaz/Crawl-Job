/**
 * tests/adapters2.spec.js
 *
 * W18: the remaining adapters keep real fields, never fabricate a link or a
 * description, and distinguish an empty result from a page failure.
 */

const tests = [];

const LONG_TEXT = "This role owns the data platform and works with the ingestion team every day. ".repeat(3);

function ctxWith(handler) {
    return {
        transport: "http",
        fetchJson: async (url, opts) => handler(String(url), opts),
        fetchText: async (url) => handler(String(url))
    };
}

async function loadAdapter(id) {
    const { loadProviders, resetProviderCache } = await import("../dist/providers/index.js");
    resetProviderCache();
    const providers = await loadProviders();
    const provider = providers.find((p) => p.id === id);
    if (!provider) throw new Error(`${id} provider not loaded`);
    return provider;
}

tests.push({
    name: "workable keeps blank cells in place and never fabricates a slug",
    run: async () => {
        const provider = await loadAdapter("workable");
        const markdown = [
            "| Title | Department | Location | Type | Salary | Posted | Details |",
            "| --- | --- | --- | --- | --- | --- | --- |",
            "| Backend Engineer | Engineering | Berlin | Full-time |  | 2 days ago | [View](https://apply.workable.com/acme/j/ABC123/) |",
            "| Broken Row | Engineering | Berlin | Full-time |  | 3 days ago | no link here |"
        ].join("\n");

        const jobs = await provider.fetch({ name: "Acme", workableSlug: "acme" }, ctxWith(async () => markdown));

        if (jobs.length !== 1) throw new Error(`expected 1 usable row, got ${jobs.length}`);
        const job = jobs[0];
        if (job.url !== "https://apply.workable.com/acme/j/ABC123/") throw new Error(`url: ${job.url}`);
        if (job.sourceJobId !== "ABC123") throw new Error(`source id: ${job.sourceJobId}`);
        if (job.salary !== undefined) throw new Error("blank salary became a value");
        if (!job.postedAt) throw new Error("posted date lost because of the blank cell");
        if (job.description !== "") throw new Error("description invented");
    }
});

tests.push({
    name: "workday keeps page one when page two fails and hydrates a description",
    run: async () => {
        const provider = await loadAdapter("workday");
        const entry = {
            name: "Stripe",
            workdayTenant: "stripe",
            workdayInstance: "wd1",
            workdaySite: "stripe"
        };

        let listCalls = 0;
        const ctx = ctxWith(async (url) => {
            if (url.includes("/wday/cxs/") && url.endsWith("/jobs")) {
                listCalls += 1;
                if (listCalls === 1) {
                    return {
                        jobs: Array.from({ length: 20 }, (_, index) => ({
                            title: `Role ${index}`,
                            externalPath: `/stripe/job/Role-${index}`,
                            location: "Bengaluru",
                            postedOn: "Posted Today"
                        }))
                    };
                }
                throw new Error("page two failed");
            }

            return { jobPostingInfo: { jobDescription: `<p>${LONG_TEXT}</p>` } };
        });

        const jobs = await provider.fetch(entry, ctx);
        if (jobs.length !== 20) throw new Error(`expected page one only, got ${jobs.length}`);
        if (!jobs[0].description.includes("data platform")) throw new Error("description not hydrated");
        if (jobs[0].descriptionFormat !== "html") throw new Error("description format lost");
        if (!jobs[0].sourceJobId) throw new Error("source id lost");
    }
});

tests.push({
    name: "recruitee keeps description, apply URL and source id",
    run: async () => {
        const provider = await loadAdapter("recruitee");
        const ctx = ctxWith(async () => ({
            offers: [
                {
                    id: 987,
                    title: "Site Reliability Engineer",
                    description: `<p>${LONG_TEXT}</p>`,
                    requirements: "<ul><li>Linux</li></ul>",
                    careers_url: "https://acme.recruitee.com/o/sre",
                    careers_apply_url: "https://acme.recruitee.com/o/sre/c/new",
                    city: "Amsterdam",
                    country: "Netherlands",
                    remote: true,
                    published_at: "2026-11-10T00:00:00Z"
                }
            ]
        }));

        const jobs = await provider.fetch({ name: "Acme", api: "https://acme.recruitee.com/api/offers/" }, ctx);

        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);
        const job = jobs[0];
        if (!job.description.includes("data platform")) throw new Error("description lost");
        if (job.sourceJobId !== "987") throw new Error("source id lost");
        if (!job.applyUrl?.endsWith("/c/new")) throw new Error("apply URL lost");
        if (job.remoteMode !== "remote") throw new Error("remote flag lost");
    }
});

tests.push({
    name: "jobstreet resolves a relative link and does not promote a teaser to a description",
    run: async () => {
        const provider = await loadAdapter("jobstreet");
        const ctx = ctxWith(async () => ({
            data: [
                {
                    id: "88776655",
                    title: "Data Analyst",
                    teaser: "Short teaser",
                    jobUrl: "/id/job/88776655",
                    location: "Jakarta",
                    listingDate: "2026-11-01T00:00:00Z",
                    branding: { companyName: "Acme" }
                }
            ]
        }));

        const jobs = await provider.fetch(
            { name: "Jobstreet", provider: "jobstreet", pageSize: 30, maxPages: 1 },
            ctx
        );

        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);
        const job = jobs[0];
        if (job.url !== "https://id.jobstreet.com/id/job/88776655") throw new Error(`url: ${job.url}`);
        if (job.description !== "") throw new Error("teaser promoted to a description");
        if (job.sourceJobId !== "88776655") throw new Error("source id lost");
    }
});

tests.push({
    name: "solidjobs keeps the description it was given",
    run: async () => {
        const provider = await loadAdapter("solidjobs");
        const ctx = ctxWith(async () => ({
            jobs: [
                {
                    id: "solid-1",
                    title: "Platform Engineer",
                    url: "https://solid.jobs/offer/solid-1",
                    company: "Acme",
                    locations: ["Warsaw"],
                    description: `<p>${LONG_TEXT}</p>`
                }
            ]
        }));

        const jobs = await provider.fetch(
            { name: "Solid", careers_url: "https://solid.jobs/public-api/offers/it" },
            ctx
        );

        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);
        if (!jobs[0].description.includes("data platform")) throw new Error("description lost");
        if (jobs[0].sourceJobId !== "solid-1") throw new Error("source id lost");
    }
});

tests.push({
    name: "arbeitsagentur keeps the refnr as the source id",
    run: async () => {
        const provider = await loadAdapter("arbeitsagentur");
        const ctx = ctxWith(async () => ({
            stellenangebote: [
                {
                    refnr: "10001-1234567-S",
                    titel: "Machine Learning Engineer",
                    arbeitgeber: "Acme GmbH",
                    arbeitsort: { ort: "Berlin", region: "Berlin" }
                }
            ]
        }));

        const jobs = await provider.fetch({ name: "AA", arbeitsagentur: { keywords: ["ML Engineer"] } }, ctx);

        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);
        if (jobs[0].sourceJobId !== "10001-1234567-S") throw new Error("refnr not kept as source id");
    }
});

tests.push({
    name: "an empty feed is an empty result, not an error",
    run: async () => {
        const provider = await loadAdapter("remotive");
        const jobs = await provider.fetch({ name: "Remotive" }, ctxWith(async () => ({ jobs: [] })));
        if (jobs.length !== 0) throw new Error(`expected 0 jobs, got ${jobs.length}`);
    }
});

tests.push({
    name: "a malformed feed row is skipped without dropping its neighbours",
    run: async () => {
        const provider = await loadAdapter("remoteok");
        const ctx = ctxWith(async () => [
            { legal: "metadata" },
            { title: "Good Role", url: "https://remoteok.com/remote-jobs/1", company: "Acme", description: LONG_TEXT },
            { title: "No URL Role", company: "Acme" }
        ]);

        const jobs = await provider.fetch({ name: "RemoteOK", provider: "remoteok" }, ctx);
        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);
        if (jobs[0].title !== "Good Role") throw new Error("wrong row kept");
    }
});

export default tests;
