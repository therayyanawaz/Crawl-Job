<p align="center">
  <img src="docs/assets/crawl-job-hero.svg" alt="Crawl-Job: collect job listings from many sources, run them through one validated ingestion pipeline, and store the results" width="100%">
</p>

<h1 align="center">Crawl-Job</h1>

<p align="center">
  A configurable, local-first job discovery and application operations toolkit.<br>
  <strong>Collect. Normalize. Deduplicate. Track.</strong>
</p>

<p align="center">
  <a href="https://github.com/therayyanawaz/Crawl-Job/actions/workflows/ci.yml"><img src="https://github.com/therayyanawaz/Crawl-Job/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI workflow"></a>
  <img src="https://img.shields.io/badge/Node.js-22.15%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.15 or later">
  <img src="https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white" alt="TypeScript ESM">
  <img src="https://img.shields.io/badge/PostgreSQL-supported-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#commands">Commands</a> ·
  <a href="docs/OPERATIONS.md">Operations guide</a>
</p>

---

Crawl-Job gathers job listings from public feeds, search APIs, company career systems, and selected job portals. It validates and normalizes records through a shared ingestion path, writes them to a Crawlee dataset and PostgreSQL, and reports how each source performed.

The repository also includes a command-line application tracker backed by Markdown and SQLite. It supports status history, follow-up planning, job-description evaluation, and report generation.

> [!NOTE]
> Crawl-Job is a CLI and scheduled worker. It does not provide a web dashboard or HTTP API. Live-source availability depends on the provider, current site behavior, network access, and your configuration.

## What you get

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>01 &nbsp; Discovery</strong><br>
      RSS, search, HTTP, ATS, and optional Playwright collection paths let you combine providers without requiring a browser for every source.
    </td>
    <td width="50%" valign="top">
      <strong>02 &nbsp; Data quality</strong><br>
      Schema checks, canonical identity, duplicate suppression, source outcomes, and a shared persistence path keep records inspectable.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>03 &nbsp; Operations</strong><br>
      Health reports, metrics, rate-limit controls, alerts, archive workflows, paid-search admission, and deployment checks support routine operation.
    </td>
    <td width="50%" valign="top">
      <strong>04 &nbsp; Applications</strong><br>
      A Markdown-first tracker, SQLite query index, follow-up cadence, evaluation, ATS-safe PDFs, and analysis tools support the application workflow.
    </td>
  </tr>
</table>

## How it works

~~~mermaid
flowchart LR
    Q["Search queries<br/>Portal configuration"] --> F["RSS and feeds"]
    Q --> A["Search APIs"]
    Q --> H["HTTP sources"]
    Q --> T["ATS and company providers"]
    Q --> B["Optional browser routes"]

    F --> N["Normalize<br/>Validate"]
    A --> N
    H --> N
    T --> R["Filter and rank"]
    R --> N
    B --> N

    N --> D["Identity and dedup"]
    D --> I["Shared ingestion"]
    I --> DS["Crawlee dataset"]
    I --> PG["PostgreSQL"]
    I --> M["Metrics and health"]
~~~

The main crawler tries lightweight collection first. The Playwright tier is conditional: it starts when earlier collection is empty or known to be incomplete, and <code>HEADLESS_ALWAYS=1</code> can force it. Indeed and LinkedIn browser routes are off by default.

Browser outcomes distinguish a valid empty result from a block, navigation failure, partial extraction, or page-layout drift. A model-assisted extractor can help with eligible drift or partial pages; it is optional and the selector path remains available.

The application tracker is a separate local workflow:

~~~mermaid
flowchart LR
    MD["Applications Markdown"] --> SYNC["Sync"]
    SYNC --> DB["SQLite index"]
    DB --> QUERY["Query, history, cadence"]
    QUERY --> REPORT["Analysis and reports"]
~~~

For implementation detail and known limits, see [Architecture](docs/ARCHITECTURE.md) and the [capability register](docs/CAPABILITIES.md).

## Sources and adapters

| Path | Included sources | Notes |
| --- | --- | --- |
| RSS | Himalayas, Jobicy, Indeed | Lightweight collection; no browser required. |
| Search API | Serper; a standalone JSearch adapter module | Serper is disabled when <code>SERPER_API_KEY</code> is absent. JSearch is not called by the default orchestrator. |
| Direct HTTP | Internshala, Naukri | Parses source data without Playwright. |
| Provider plugins | Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Recruitee, IBM, and more | Dynamically loaded from <code>src/providers/</code> and selected through portal configuration. |
| Remote-feed plugins | RemoteOK, Remotive, Working Nomads | Used by the provider system when company entries are not configured. |
| Browser routes | Cutshort, Foundit, Shine, TimesJobs, Wellfound | Requires Chromium and depends on current site markup. |
| Optional browser routes | Indeed, LinkedIn | Disabled unless enabled explicitly. |

Additional provider modules include Arbeitsagentur, Glints, JobStreet, and SolidJobs. Live availability and access rules vary by site. The [capability register](docs/CAPABILITIES.md) records what is fixture-tested and where live verification is still needed. See [provider verification](docs/PROVIDER_VERIFICATION.md) for dated Greenhouse and Lever checks.

## Quick start

### Prerequisites

| Requirement | Version or use |
| --- | --- |
| Node.js | Minimum supported: <code>22.15.0</code>. The repository pins <code>22.23.1</code> in <code>.nvmrc</code>. |
| PostgreSQL | Used for durable crawl-job persistence; CI runs PostgreSQL 16. |
| Chromium | Optional until you run browser routes or PDF generation that launches Playwright. |
| Model provider | Optional for extraction and evaluation workflows. |

See [runtime policy](docs/RUNTIME.md) for the supported Node versions.

### 1. Install dependencies

~~~bash
nvm install
nvm use
npm ci
~~~

On Windows without <code>nvm</code>, install Node.js 22.15.0 or later. Install the browser only if you need it:

~~~bash
npx playwright install chromium
~~~

On Linux, Playwright can install required operating-system packages with <code>npx playwright install --with-deps chromium</code>.

To check the built installation before configuring external services, run <code>npm run build</code> and <code>npm run preflight</code>.

### 2. Create the environment file

~~~bash
cp .env.example .env
~~~

In PowerShell:

~~~powershell
Copy-Item .env.example .env
~~~

Set your database connection in <code>.env</code>:

~~~dotenv
DB_HOST=localhost
DB_PORT=5432
DB_USER=crawl_job
DB_PASSWORD=replace-with-a-long-local-secret
DB_NAME=crawl_job
~~~

Create a PostgreSQL role and database using your normal database administration workflow. For <code>psql</code>, run as a database administrator and replace the example password:

~~~sql
CREATE ROLE crawl_job LOGIN PASSWORD 'replace-with-a-long-local-secret';
CREATE DATABASE crawl_job OWNER crawl_job;
~~~

API keys are optional and should be added only for sources you intend to use. Paid API requests may incur charges. Do not commit your <code>.env</code> file.

### 3. Validate, migrate, and start

~~~bash
npm run env:check
npm run db:migrate
npm start
~~~

For verbose logs use <code>npm run start:verbose</code>. For a compiled run, use <code>npm run build</code> followed by <code>npm run start:prod</code>.

<details>
  <summary><strong>Configure company career pages</strong></summary>

Copy <code>config/portals.example.yml</code> to <code>config/portals.yml</code>. Replace or remove the sample company, then add the companies and filters you actually want:

~~~yaml
tracked_companies:
  - name: ExampleCo
    careers_url: https://boards.greenhouse.io/exampleco
~~~

Validate the file and see which adapters load:

~~~bash
npm run validate:portals
npm run providers:scan
~~~

</details>

## Configuration

The checked-in <code>.env.example</code> is the starting point. The [configuration reference](docs/CONFIGURATION.md) documents all supported variables and defaults.

### Search and browser controls

The crawler accepts JSON search queries through <code>SEARCH_QUERIES</code>:

~~~dotenv
SEARCH_QUERIES=[{"keywords":"junior software engineer","location":"India","maxResults":25}]
~~~

When unset, built-in queries are used. The YAML provider configuration has its own <code>search_queries</code> entries and uses <code>max_results</code>.

| Variable | Use |
| --- | --- |
| <code>HEADLESS_SKIP_THRESHOLD</code> | Set the collection threshold for launching browser fallback. |
| <code>HEADLESS_ALWAYS=1</code> | Force the browser tier. |
| <code>HEADLESS_MAX_CONCURRENCY</code> | Cap browser concurrency. |
| <code>ENABLE_DOMAIN_RATE_LIMITING=true</code> | Keep per-domain pacing controls enabled. |
| <code>ENABLE_INDEED=true</code> | Enable Indeed browser routes. |
| <code>ENABLE_LINKEDIN=true</code> | Enable LinkedIn browser routes. Use credentials only where authorized. |
| <code>PROXY_URLS</code> | Optional comma-separated proxy endpoints; treat embedded credentials as secrets. |

### Paid search budgets

Paid-search admission can limit daily requests and estimated spend:

~~~dotenv
PAID_SEARCH_DAILY_REQUEST_BUDGET=100
PAID_SEARCH_DAILY_COST_USD=5
SERPER_COST_PER_REQUEST_USD=0.01
~~~

A request is reserved before it is sent, including failed or uncertain attempts. Estimates are local guardrails, not a statement of provider billing. See [paid search admission](docs/CONFIGURATION.md#paid-search-admission).

### Candidate profile

Candidate preferences live in <code>config/profile.yml</code>. The example profile is not loaded as an automatic fallback. Review the profile before using candidate-specific filters or evaluation.

## Optional AI setup

Model-assisted extraction and application evaluation require a configured provider. The selector-based extraction path remains available when no model is configured or a model call fails.

Build and run the bundled provider selector:

~~~bash
npm --prefix model-select ci
npm --prefix model-select run build
npm run setup
~~~

This writes <code>.env.modelselect</code>, which is ignored by Git. The selector supports local providers such as Ollama and a catalog of remote providers. See the [model-select guide](model-select/README.md) for authentication and provider details.

The evaluator omits CV contact details by default. Set <code>JD_EVALUATOR_SHARE_CV=true</code> only when you intend to send the full CV to the configured model provider.

## Commands

### Build and test

| Command | Purpose |
| --- | --- |
| <code>npm run dev</code> | Watch and run the TypeScript entry point. |
| <code>npm run build</code> | Compile the project into <code>dist/</code>. |
| <code>npm run typecheck</code> | Type-check without emitting output. |
| <code>npm test</code> | Build and run the root test suite. |
| <code>npm run test:fast</code> | Run tests against the current build. |
| <code>npm run test:live</code> | Run opt-in live tests; external services may be contacted. |
| <code>npm run preflight</code> | Check Node, dependency resolution, and built command files without contacting external services. |
| <code>npm run docs:check</code> | Check capability docs against the source registry. |
| <code>npm run deploy:check</code> | Check deployment assumptions and assets. |

The fixture suite does not prove current behavior on live job sites. Database integration checks use a separate test database and require the explicit <code>CRAWL_JOB_TEST_DB=1</code> opt-in.

The model selector has its own package checks:

~~~bash
npm --prefix model-select ci
npm --prefix model-select run build
npm --prefix model-select test
~~~

### Data and maintenance

~~~bash
npm run db:migrate
npm run db:migrate:check
npm run export
npm run doctor
npm run monitor:json
~~~

<code>npm run db:migrate:check</code> checks PostgreSQL connectivity only (exit 0 if reachable, 1 if not). To inspect the migration ledger without changing it, run <code>npm run db:migrate -- --check</code>: 0 means current, 1 means it could not be inspected, 2 means migration drift, and 3 means migrations are pending. It checks the ledger, not every table or row.

Preview archival and cleanup before applying maintenance:

~~~bash
npm run archive:preview
npm run cleanup:preview
npm run maintenance:dry
~~~

For deployment, scheduling, health probes, recovery, and alerts, follow the [operations runbook](docs/OPERATIONS.md).

### Benchmarks

~~~bash
npm run benchmark:small
npm run benchmark:medium
npm run benchmark:large
~~~

Benchmarks use generated local inputs and measure implementation stages, not live-site throughput. See [performance methodology](docs/PERFORMANCE.md).

## Application tracking

The tracker uses Markdown as its canonical list and a local SQLite database as a query index. The default Markdown file is <code>data/applications.md</code>; set <code>CRAWL_JOB_TRACKER</code> to use another file. The default index path is derived from the Markdown filename and can be overridden with <code>CRAWL_JOB_TRACKER_DB</code>.

~~~bash
npm run tracker:sync
npm run tracker:query -- --status Applied --json
npm run tracker:history -- --id 5
npm run tracker:cadence -- --summary
~~~

The CLI also supports merge and deduplication, reconciliation, job evaluation, PDF and cover-letter generation, pattern analysis, ATS scanning, report-number reservation, and URL-liveness checks. See command help, such as <code>npm run tracker:evaluate:help</code> and <code>npm run tracker:pdf:help</code>.

Treat tracker content, candidate profiles, and generated reports as personal data. Keep them in access-controlled locations.

## Data, health, and operations

| Artifact | What it contains |
| --- | --- |
| <code>storage/datasets/default/</code> | Crawlee dataset used by export and archive workflows. |
| PostgreSQL <code>jobs</code> table | Durable job records and migration-managed indexes. |
| <code>storage/dedup-store.json</code> | Persistent duplicate-detection state. |
| <code>storage/metrics-snapshot.json</code> | Request, extraction, persistence, and stage metrics. |
| <code>storage/health-report.json</code> | Latest health assessment: healthy, degraded, or critical. |
| <code>storage/rate-limit-report.json</code> | Rate-limit and proxy diagnostics. |
| <code>storage/last-ranking.json</code> | Recent ranking details for provider results. |
| <code>log.txt</code> | Crawler run log. |

Optional notifications support Slack, a generic webhook, and local email tooling. S3-compatible archive uploads are configurable. Runtime state, logs, database records, and reports are application data; define retention and backups before a long-running deployment.

## Security boundaries

- **HTTP provider requests:** outbound URL and redirect checks validate destinations and resolved addresses.
- **Browser requests:** routing and DNS checks do not pin every Chromium connection or cover every redirect. Use a dedicated browser environment with firewall or proxy rules that deny private, loopback, and link-local destinations.
- **Credentials:** keep provider keys, cookies, database passwords, proxy credentials, and model configuration out of commits and logs.
- **Database transport:** use <code>PGSSL=true</code> where supported. <code>PGSSL_INSECURE=true</code> disables certificate verification and should be limited to a trusted self-signed server.
- **Model privacy:** review provider data handling and minimize prompt content. Full CV sharing is explicit opt-in for the evaluator.
- **Access controls:** a block, challenge, or login wall is an access outcome. Do not use stored credentials or cookies without authorization.

Read the [browser and deployment isolation guidance](docs/OPERATIONS.md#browser-and-deployment-isolation). Safe operation also depends on network policy, host configuration, credentials, and provider terms.

## Deployment

The repository includes a non-root Docker image, Compose service, Linux setup and deploy scripts, systemd service and timer files, health probes, and rollback tooling.

~~~bash
docker build -t crawl-job .
docker compose up --build
~~~

Before using Compose, configure <code>.env</code>, ensure PostgreSQL is reachable from inside the container, and make the mounted <code>storage/</code> and <code>logs/</code> directories writable by the container user. Chromium in Docker needs the Playwright seccomp profile appropriate to the installed browser; deployment details are in the [operations guide](docs/OPERATIONS.md).

The crawler does not listen on a port. Docker and systemd use the project's health probe rather than an HTTP endpoint.

## Project docs

| Guide | Covers |
| --- | --- |
| [First run](docs/FIRST_RUN.md) | Clean-machine setup and first crawl. |
| [Architecture](docs/ARCHITECTURE.md) | Runtime components and persistence flow. |
| [Configuration](docs/CONFIGURATION.md) | Environment variables, defaults, budgets, and profile policy. |
| [Operations](docs/OPERATIONS.md) | Alerts, maintenance, deployment, isolation, and recovery. |
| [Capabilities](docs/CAPABILITIES.md) | Implemented scope, verification evidence, and known limits. |
| [Performance](docs/PERFORMANCE.md) | Measurement method and benchmark boundaries. |
| [Runtime](docs/RUNTIME.md) | Node support and deployment runtime policy. |
| [Model selector](model-select/README.md) | Provider setup and authentication. |

## Repository map

~~~text
.
|-- src/
|   |-- sources/       Feed, search, and direct HTTP adapters
|   |-- providers/     Dynamically loaded ATS and remote-feed plugins
|   |-- extractors/    Portal-specific browser extraction
|   |-- services/      Model-assisted extraction and evaluation
|   |-- db/            PostgreSQL access and migrations
|   +-- utils/         Ingestion, deduplication, operations, tracker tools
|-- config/            Portal and candidate-profile templates
|-- data/              Tracker data and local workflow files
|-- templates/         Tracker and follow-up templates
|-- model-select/      Interactive model/provider configuration
|-- tests/             Root test runner and specifications
|-- docs/              Architecture, operations, and capability guides
|-- deploy/            Docker, systemd, deployment, and recovery assets
|-- storage/           Local runtime state; created at runtime
~~~

## Responsible collection

Use Crawl-Job only for sources you are authorized to access. Follow source terms, robots guidance, privacy requirements, and applicable law. Keep domain pacing conservative and stop when a source blocks or requests authentication.

## License

Crawl-Job is distributed under the [MIT License](LICENSE).
