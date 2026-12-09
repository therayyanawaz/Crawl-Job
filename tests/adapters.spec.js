/**
 * tests/adapters.spec.js
 *
 * W17: Greenhouse, Ashby, Lever and SmartRecruiters pass realistic list/detail
 * fixtures through normalization and the shared ingestion boundary.
 */

const tests = [];

const LONG_TEXT = "We build reliable systems and this role owns the ingestion pipeline end to end. ".repeat(3);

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

async function ingest(record) {
    const { decideIngestion } = await import("../dist/domain/ingest.js");
    return decideIngestion(record);
}

async function toRecord(job) {
    const { providerJobToRawListing } = await import("../dist/domain/providerRecord.js");
    return providerJobToRawListing(job);
}

tests.push({
    name: "greenhouse keeps content, location.name, source id and separate posted/updated times",
    run: async () => {
        const provider = await loadAdapter("greenhouse");
        const entry = {
            name: "Acme",
            careers_url: "https://boards.greenhouse.io/acme",
            api: "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true"
        };

        const ctx = ctxWith(async () => ({
            jobs: [
                {
                    id: 4567,
                    title: "Backend Engineer",
                    absolute_url: "https://boards.greenhouse.io/acme/jobs/4567",
                    location: { name: "Bengaluru, India" },
                    offices: [{ name: "Remote" }],
                    content: `<p>${LONG_TEXT}</p>`,
                    updated_at: "2026-11-01T00:00:00Z",
                    first_published: "2026-10-01T00:00:00Z"
                }
            ]
        }));

        const jobs = await provider.fetch(entry, ctx);
        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);

        const job = jobs[0];
        if (!job.description.includes("ingestion pipeline")) throw new Error("content dropped");
        if (job.descriptionFormat !== "html") throw new Error("description format lost");
        if (job.location !== "Bengaluru, India, Remote") throw new Error(`location: ${job.location}`);
        if (job.sourceJobId !== "4567") throw new Error("source id lost");
        if (new Date(job.postedAt).toISOString() !== "2026-10-01T00:00:00.000Z") {
            throw new Error(`postedAt should be first_published, got ${new Date(job.postedAt).toISOString()}`);
        }
        if (new Date(job.updatedAt).toISOString() !== "2026-11-01T00:00:00.000Z") {
            throw new Error("updatedAt lost");
        }

        const decision = await ingest(await toRecord(job));
        if (!decision.accepted) throw new Error(`ingestion refused: ${decision.reason}`);
    }
});

tests.push({
    name: "ashby honours jobUrl/applyUrl/publishedAt and does not require an id",
    run: async () => {
        const provider = await loadAdapter("ashby");
        const entry = { name: "Acme", careers_url: "https://jobs.ashbyhq.com/acme" };

        const ctx = ctxWith(async () => ({
            jobs: [
                {
                    title: "Product Designer",
                    jobUrl: "https://jobs.ashbyhq.com/acme/designer-1",
                    applyUrl: "https://jobs.ashbyhq.com/acme/designer-1/application",
                    publishedAt: "2026-11-20T00:00:00Z",
                    isListed: true,
                    location: "London",
                    secondaryLocations: [{ location: "Berlin" }],
                    descriptionHtml: `<p>${LONG_TEXT}</p>`,
                    compensation: {
                        minValue: 60000,
                        maxValue: 80000,
                        currencyCode: "EUR",
                        interval: "yearly",
                        compensationTierSummary: "€60K – €80K"
                    }
                },
                {
                    title: "Hidden Role",
                    jobUrl: "https://jobs.ashbyhq.com/acme/hidden",
                    isListed: false,
                    descriptionHtml: `<p>${LONG_TEXT}</p>`
                }
            ]
        }));

        const jobs = await provider.fetch(entry, ctx);
        if (jobs.length !== 1) throw new Error(`expected only the listed job, got ${jobs.length}`);

        const job = jobs[0];
        if (job.url !== "https://jobs.ashbyhq.com/acme/designer-1") throw new Error(`url: ${job.url}`);
        if (job.applyUrl !== "https://jobs.ashbyhq.com/acme/designer-1/application") {
            throw new Error("applyUrl lost");
        }
        if (!job.locations.includes("Berlin")) throw new Error("secondary location lost");
        if (job.compensation?.currency !== "EUR") throw new Error("currency invented or lost");
        if (job.compensation?.annualMin !== 60000) throw new Error("annual min wrong");
        if (new Date(job.postedAt).toISOString() !== "2026-11-20T00:00:00.000Z") throw new Error("publishedAt lost");

        const decision = await ingest(await toRecord(job));
        if (!decision.accepted) throw new Error(`ingestion refused: ${decision.reason}`);
    }
});

tests.push({
    name: "lever keeps description sections, apply URL, source id and regional host",
    run: async () => {
        const provider = await loadAdapter("lever");
        const entry = { name: "Acme", careers_url: "https://jobs.eu.lever.co/acme" };

        const detected = provider.detect(entry);
        if (!detected?.api.includes("api.eu.lever.co")) throw new Error(`regional host: ${detected?.api}`);

        const ctx = ctxWith(async () => [
            {
                id: "lever-123",
                text: "Data Engineer",
                hostedUrl: "https://jobs.eu.lever.co/acme/lever-123",
                applyUrl: "https://jobs.eu.lever.co/acme/lever-123/apply",
                descriptionPlain: "",
                description: `<p>${LONG_TEXT}</p>`,
                lists: [{ text: "Requirements", content: "<li>SQL</li>" }],
                categories: {
                    location: "Berlin",
                    allLocations: ["Berlin", "Remote"],
                    commitment: "Full-time",
                    workplaceType: "remote"
                },
                createdAt: "2026-10-05T00:00:00Z",
                updatedAt: "2026-11-05T00:00:00Z"
            }
        ]);

        const jobs = await provider.fetch(detected, ctx);
        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);

        const job = jobs[0];
        if (!job.description.includes("ingestion pipeline")) throw new Error("description dropped");
        if (job.applyUrl !== "https://jobs.eu.lever.co/acme/lever-123/apply") throw new Error("applyUrl lost");
        if (job.sourceJobId !== "lever-123") throw new Error("source id lost");
        if (job.remoteMode !== "remote") throw new Error("workplace type lost");
        if (!job.locations.includes("Remote")) throw new Error("allLocations lost");

        const decision = await ingest(await toRecord(job));
        if (!decision.accepted) throw new Error(`ingestion refused: ${decision.reason}`);
    }
});

tests.push({
    name: "smartrecruiters hydrates detail refs and never uses the API ref as the job link",
    run: async () => {
        const provider = await loadAdapter("smartrecruiters");
        const entry = { name: "Acme", careers_url: "https://careers.smartrecruiters.com/Acme" };

        const ctx = ctxWith(async (url) => {
            if (url.includes("/postings/") && !url.includes("?")) {
                return {
                    id: "744000012345678",
                    name: "Platform Engineer",
                    jobAd: {
                        sections: {
                            jobDescription: { title: "Job Description", text: `<p>${LONG_TEXT}</p>` },
                            qualifications: { title: "Qualifications", text: "<ul><li>Go</li></ul>" }
                        }
                    }
                };
            }

            return {
                totalFound: 1,
                content: [
                    {
                        id: "744000012345678",
                        name: "Platform Engineer",
                        ref: "https://api.smartrecruiters.com/v1/companies/Acme/postings/744000012345678",
                        releasedDate: "2026-11-02T00:00:00Z",
                        location: { city: "Bengaluru", country: "in", remote: false },
                        company: { identifier: "Acme" }
                    }
                ]
            };
        });

        const jobs = await provider.fetch(entry, ctx);
        if (jobs.length !== 1) throw new Error(`expected 1 job, got ${jobs.length}`);

        const job = jobs[0];
        if (job.url.includes("api.smartrecruiters.com")) throw new Error("API ref used as job link");
        if (job.url !== "https://jobs.smartrecruiters.com/Acme/744000012345678") throw new Error(`url: ${job.url}`);
        if (!job.description.includes("ingestion pipeline")) throw new Error("detail description not hydrated");
        if (new Date(job.postedAt).toISOString() !== "2026-11-02T00:00:00.000Z") throw new Error("releasedDate lost");

        const decision = await ingest(await toRecord(job));
        if (!decision.accepted) throw new Error(`ingestion refused: ${decision.reason}`);
    }
});

tests.push({
    name: "smartrecruiters keeps page one when page two fails, and refuses an unhydrated record",
    run: async () => {
        const provider = await loadAdapter("smartrecruiters");
        const entry = {
            name: "Acme",
            api: "https://api.smartrecruiters.com/v1/companies/Acme/postings?limit=100&offset=0&status=PUBLIC"
        };

        const page = Array.from({ length: 100 }, (_, index) => ({
            id: String(9000 + index),
            name: `Role ${index}`,
            releasedDate: "2026-11-02T00:00:00Z",
            location: { city: "Pune", country: "in" },
            company: { identifier: "Acme" }
        }));

        let listCalls = 0;
        const ctx = ctxWith(async (url) => {
            if (url.includes("/postings/") && !url.includes("?")) {
                throw new Error("detail unavailable");
            }
            listCalls += 1;
            if (listCalls === 1) return { totalFound: 250, content: page };
            throw new Error("page two failed");
        });

        const jobs = await provider.fetch(entry, ctx);
        if (jobs.length !== 100) throw new Error(`expected the first page, got ${jobs.length}`);
        if (jobs[0].description !== "") throw new Error("description invented");

        const decision = await ingest(await toRecord(jobs[0]));
        if (decision.accepted) throw new Error("a record without a description was accepted");
        if (!decision.reason.includes("description")) throw new Error(`reason: ${decision.reason}`);
    }
});

export default tests;
