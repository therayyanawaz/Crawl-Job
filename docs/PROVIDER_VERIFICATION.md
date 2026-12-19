# Provider verification

## Local adapter check

`npm run verify:providers` loads adapter modules and runs URL detection on
fixed examples. It does not fetch provider feeds or verify live job availability.
With `-- --json`, the report includes `evidence.mode: "adapter-fixture"`,
`evidence.liveChecked: false`, and the number of sample detections attempted.
A module can load without having a matching sample; the count is not the
number of verified providers. The contract tests below cover response parsing.

## Last recorded live check

On **18 December 2026 at 20:13 UTC**, the Greenhouse and Lever adapters read two public posting feeds without credentials. Counts are for the response to each request, before filtering or storage.

| Feed | HTTP | Source rows | Normalized jobs | Result |
| --- | --- | --- | --- | --- |
| [Greenhouse's Greenhouse board](https://boards-api.greenhouse.io/v1/boards/greenhouse/jobs) | 200 | 21 | 21 | Listings returned |
| [Lever's own postings feed, limited to three rows](https://api.lever.co/v0/postings/lever?mode=json&limit=3) | 200 | 0 | 0 | Valid empty response |

This is a point-in-time adapter check, not a full crawl or an uptime record. It did not write to a database or follow application links. The [Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html) and [Lever Postings API](https://github.com/lever/postings-api) document these read endpoints.

## Empty is not failure

An empty `jobs` array from Greenhouse or an empty array from Lever is a successful response with zero postings. A malformed response, or a nonempty response with no usable posting titles and URLs, is a provider error. In a mixed response, the adapter keeps the usable rows. [Offline contract fixtures](../tests/providerResponse.spec.js) cover all four cases for both adapters and run with `npm test`. They do not simulate a live site failure.

## Repeat the read-only check

After installing dependencies, build with `npm run build` and run this from the repository root. It prints only counts and the observation time; an HTTP or parser error makes the command fail.

```bash
node --input-type=module <<'NODE'
import greenhouse from './dist/providers/greenhouse.js';
import lever from './dist/providers/lever.js';

for (const [adapter, api] of [
    [greenhouse, 'https://boards-api.greenhouse.io/v1/boards/greenhouse/jobs'],
    [lever, 'https://api.lever.co/v0/postings/lever?mode=json&limit=3'],
]) {
    let http;
    let sourceRows;
    const jobs = await adapter.fetch({ name: adapter.id, api }, {
        async fetchJson(url) {
            const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
            http = response.status;
            if (!response.ok) throw new Error(`${adapter.id}: HTTP ${http}`);
            const payload = await response.json();
            sourceRows = (adapter.id === 'greenhouse' ? payload?.jobs : payload)?.length;
            return payload;
        },
    });
    console.log(new Date().toISOString(), adapter.id, { http, sourceRows, jobs: jobs.length });
}
NODE
```
