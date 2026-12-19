# Operations Runbook

This guide covers day-to-day operation of `crawl-job` in local and server environments.

## 1. Common Runtime Commands

### Start

```bash
npm start
```

### Start (verbose)

```bash
npm run start:verbose
```

### Build and run compiled output

```bash
npm run build
npm run start:prod
```

### Type-check

```bash
npm run typecheck
```

### Validate required environment variables

```bash
npm run env:check
```

## 2. Database Operations

### Run migration

```bash
npm run db:migrate
```

### Connectivity check

```bash
npm run db:migrate:check
```

## 3. Maintenance Lifecycle

Maintenance CLI entrypoint: `src/maintenance.ts`.

### Archive old dataset shards

```bash
npm run archive
npm run archive -- --days 14
npm run archive:preview
```

### Upload pending archives

```bash
npm run upload
```

Requires:

- `CLOUD_UPLOAD_ENABLED=true`
- `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`
- optional `S3_ENDPOINT` for non-AWS targets

### Cleanup old archives

```bash
npm run cleanup
npm run cleanup:preview
```

### Full maintenance cycle

```bash
npm run maintenance
npm run maintenance:dry
```

### Storage and archive inventory

```bash
npm run archive:status
```

## 4. Export Data

```bash
npm run export
```

Output: `jobs_export.csv`.

### Recovering an interrupted ATS scan

On a local filesystem, this version's scan saves, recovery, `tracker reconcile`
and `maintenance reconcile --fix` refuse to overlap for pipeline files in the
same physical directory. They hold a short lock only around the tracker write,
not over provider requests. The empty `.crawl-job-tracker.lock.sqlite` sidecar
is not a state database. Leave it in place; a terminated process releases the
lock automatically. Both reconcile commands keep a non-overwriting backup
before replacement. Do not share tracker files across hosts/network filesystems,
run older writers concurrently, or edit files while a write is active. Do not
share the cache directory between different trackers.

If a scan stops during saving, finish its pending batch without contacting providers:

```bash
node dist/utils/pipeline.js tracker scan-ats --recover-only
```

This writes tracker results from the saved batch and original date, and takes
no discovery or dry-run options. A normal scan still recovers before checking
new boards. A dry run does not finish a pending batch or write tracker results;
the existing company-list cache policy still applies. Recover before editing:
removing a row that is still pending does not cancel it, and recovery may
restore that row.
If `data/cache/ats-scan.pending.json` is unreadable or incompatible, the command
stops and leaves it in place. An unreadable or invalid `data/cache/seen-urls.json`
also stops the save. Back up both files and review the tracker and history before
repairing the journal or rebuilding the seen cache; neither is silently reset.
This recovers interrupted saves after the pending file is created; it is not
a backup or a guarantee against storage failure.

## 5. Test Execution

```bash
npm test
npm run test:verbose
npm run test:fast
npm run test:watch
```

Notes:

- tests run against `dist/` artifacts
- `npm test` includes build step automatically

## 6. Deterministic Benchmarking

```bash
npm run benchmark:small
npm run benchmark:medium
npm run benchmark:large
```

Artifacts are written to `storage/benchmarks/kpi-<profile>.json`.
Inputs live in `testdata/benchmark/` (`small.json`, `medium.json`, `large.json`).

## 7. Runtime Artifacts to Monitor

- `log.txt`
- `storage/metrics-snapshot.json`
- `storage/health-report.json`
- `storage/rate-limit-report.json`
- `storage/dedup-store.json`

## 8. Health and Alerting

Health report severity values:

- `healthy`
- `degraded`
- `critical`

Alert channels supported by built-in dispatcher:

- Slack webhook (`ALERT_SLACK_WEBHOOK`)
- generic webhook (`ALERT_WEBHOOK_URL`)
- email (`ALERT_EMAIL`, requires local mail tooling)

Cooldown control: `ALERT_COOLDOWN_MIN`.

## 9. Proxy Operations

Startup flow:

1. parse manual proxies from `PROXY_URLS`
2. validate manual proxies
3. top up with free proxy sources if under `PROXY_MIN_COUNT`
4. fail fast if still below minimum

During headless run:

- periodic revalidation and replenishment via interval timer

## 10. Production Deployment Assets

### Server Bootstrap

- `deploy/setup.sh` - one-time setup script for Linux server + systemd
- `scripts/setup-server.sh` - broader setup path including PostgreSQL and Playwright deps
- `docs/FIRST_RUN.md` - exact first-run checklist for local/server setup

### Deployment Updates

- `deploy/deploy.sh` - pull/build/restart flow for service user. It records the
  commit that passed its health probe in `storage/deploy/last-known-good.json`,
  written to a temp file and renamed so a half-written marker never points a
  rollback at an unverified release.

### Service Unit and Scheduling

- `deploy/crawl-job.service` - systemd unit template
- `deploy/crawl-job.timer` - daily scheduled run (`Persistent=true`, so a run
  missed while the host was off happens once it is back). Install both files
  together:

  ```bash
  sudo cp deploy/crawl-job.{service,timer} /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now crawl-job.timer
  ```

  For timer-driven runs, switch the unit to `Type=oneshot` so a finished crawl
  is a success rather than a stopped service.

- `deploy/env.production` - production env template

### Health Probe

One probe answers "is this installation and its last crawl healthy?" in the
image (`HEALTHCHECK`), in compose, in the systemd unit (`ExecStartPost`) and
after a deploy:

```bash
node dist/healthcheck.js                     # installation only
CRAWL_JOB_HEALTHCHECK_DATA=1 node dist/healthcheck.js  # also judge the stored crawl report
```

Exit codes: `0` healthy, `1` unhealthy, `2` installation broken. Output is JSON
so a scheduler can log the reason.

### Checking the deployment before trusting it

```bash
npm run deploy:check    # node scripts/verify-deploy.mjs
```

It asserts the agreements that otherwise drift by eye: one Node version across
`.nvmrc`, the Dockerfile and the unit; the same health probe in every path;
every referenced file existing; `.dockerignore` not excluding build inputs; the
timer catching up and naming a real unit; the deploy/rollback marker pairing;
and no merge markers or double-encoded text in the deployment files.

### Rolling back

```bash
sudo -u crawl-job bash deploy/rollback.sh --dry-run   # print the plan
sudo -u crawl-job bash deploy/rollback.sh             # to a recorded verified release
sudo -u crawl-job bash deploy/rollback.sh <commit>    # to a named commit
```

If the current checkout differs from the last verified release, rollback selects
that verified release. If the current checkout is already the last verified
release, rollback selects its previous verified release, or stops if none is
recorded. An explicit commit or tag overrides that choice. After a healthy
rollback the marker records the selected release, not the one it replaced.

Rollback refuses staged or unstaged tracked edits and leaves untracked or ignored
files in place if they would collide. It creates a uniquely named
`rollback-backup-*` branch for the previous commit before checkout. The script
reports success only after the health probe and release-marker update both pass.

## 11. Recovery and Troubleshooting Playbook

### Process starts but zero jobs are stored

- inspect `storage/health-report.json`
- inspect `storage/metrics-snapshot.json`
- verify `SERPER_API_KEY`
- check if seed URLs are blocked in your network/proxy region

### Frequent `429`/`403` events

- reduce `HEADLESS_MAX_CONCURRENCY`
- increase delays via `BASE_DELAY_MS` / `RANDOM_DELAY_RANGE_MS`
- verify proxy quality and region
- evaluate paid proxy mode

### DB insert failures

- run `npm run db:migrate:check`
- verify DB credentials and network policy
- inspect logs for `saveJobToDb` errors

### Replay failed database writes

After a build, run `npm run replay-failures` against the crawler's PostgreSQL database
and the same `PERSIST_DEAD_LETTER` path. A replay takes the crawler's advisory lock
on a dedicated connection: a running crawl or another replay is refused, not interrupted.
Use a direct or session-affine PostgreSQL connection, not a transaction-pooling endpoint.
The command loads `.env` (or `DOTENV_CONFIG_PATH`); exported environment variables win
by default.
Empty queues and queues containing only unreadable records need no database connection.
`remaining` counts valid records still queued, including new arrivals; malformed lines
stay in the file for inspection. An interrupted run can try a previously stored record
again; a matching database row counts as recovered.

Stop older **replay commands** before upgrading. Unlocked external writers and processes
using a different database cannot coordinate on this lock. A session disconnect noticed
before file replacement aborts the replay; PostgreSQL and the local file are not a single
transaction. Do not depend on this local JSONL queue for power-loss durability or share
it between writers that do not use the same lock.

### High memory pressure

- lower concurrency
- reduce enabled headless sites
- increase host memory limits

### Archive upload not progressing

- verify `CLOUD_UPLOAD_ENABLED=true`
- verify S3 credentials and endpoint
- `npm run upload -- --dry-run` makes no cloud requests and writes no receipts
- with `CLOUD_UPLOAD_ENABLED=true`, cleanup keeps any archive whose receipt
  does not match the sealed manifest and the actual local file size and
  checksum. The receipt must also match the configured S3 bucket, object key,
  and canonical endpoint, including any custom path prefix or default AWS region.
  A new backup is a pair: the `.tar.gz` and a sibling `.manifest.json`.
  A fresh upload first rehearses the restore in a temporary directory. Both
  remote objects must verify before the local receipt is created. During upload,
  allow temporary disk space for the staged archive plus its restored data. Cloud retention
  requires a version 3 receipt for both objects and leaves archive-only version 2
  backups and their local manifests in place; those held backups do not prevent
  newer archives from being uploaded. Endpoint credentials, queries and fragments are not supported.
- a partial, stale, or legacy receipt requires operator verification. Keep the
  local copy; the uploader will not overwrite the previous object to repair it
  automatically. A matching receipt is evidence from upload time, not a live
  check that the cloud object still exists.
- if uploading or verifying a backup fails, a full maintenance run skips
  cleanup and exits nonzero. Local-only retention is unchanged when cloud
  upload is disabled.

### Restore from an existing cloud backup

Download the archive **and its matching manifest** to the same isolated
directory, retaining the filenames. Confirm both against your backup provenance,
then run `node dist/maintenance.js archive:restore <archive.tar.gz> --to <empty-restore-dir> --dry-run`.
If the preview verifies, repeat without `--dry-run` and check the recovered
shards before promoting them. Do not treat a missing manifest or an archive-only
receipt as evidence of recoverability.

## 12. Safe Change Management

Before changing extraction logic or rate policies:

1. run `npm run typecheck`
2. run `npm test`
3. run `npm run archive:preview` and `npm run cleanup:preview` if changing maintenance code
4. validate with `npm run start:verbose` in a short controlled run

## Browser page outcomes

Every browser extractor returns a page outcome, and the router records it:

| Outcome | Meaning |
| --- | --- |
| `completed` | Real records were read (structured data or selectors). |
| `completed_empty` | A real result page with zero results, or a closed posting. |
| `partial` | Some items were read, some were skipped. |
| `blocked` | CAPTCHA, challenge page, access denial or login wall. |
| `drift` | The expected structure is gone, so the layout probably changed. |
| `navigation` | The page did not load as expected (error page, wrong URL). |

A block page is never stored as a vacancy. A result page with no jobs is not
counted as a failure. `drift` and `partial` are the only outcomes that fall back
to model extraction; a block or a closed posting does not.

The counts are per run and per source in `src/utils/pageOutcomes.ts`. A run can
therefore report "indeed: 3 blocked, 12 completed, 1 drift" instead of a bare
zero.

## Live canary procedure (manual, opt-in)

Live browser checks are not part of the default suite. A person with permission
may run one:

1. Set only the flags for the board you are allowed to check, for example
   `ENABLE_INDEED=true`, and a small query.
2. Run one query with a page cap of one and a concurrency of one.
3. Record for each page: the outcome kind, the count of cards, the count of
   detail URLs, and the count of stored records.
4. Mark a board "verified live" in the capability registry only when a canary
   produced stored records and no block page.

Until a canary has run, the selector-based extraction of every board is
**unverified against the live site**. The fixture suite proves the decision
logic, not the current HTML.

## Handing work to a reviewer

`npm run handoff` writes a review package to `storage/handoff/<timestamp>/`.
The package holds only the files that changed, a `MANIFEST.json` with their
SHA-256 hashes, and a `REVIEW.md` that starts with what the package does not
prove.

- Only these paths can enter: `src/`, `tests/`, `scripts/`, `docs/`,
  `config/`, `deploy/`, `migrations/`, plus a few root files.
- `.env*` at any depth, `storage/`, `reports/`, `logs/`, `data/`, `dist/`,
  `artifacts/`, `node_modules/` and `.git/` can never enter.
- If one included file matches a credential pattern, the build stops with
  exit 2 and writes no package.
- `npm run handoff:check <folder>` re-hashes a package. It exits 1 when a file
  changed, is missing or was added after handoff, and 2 when no folder is
  given. The manifest is untrusted input: a path that leaves `files/` (for
  example `../x`, `C:/...` or an absolute path), a symlink, an unreadable
  manifest and a malformed hash all fail the check instead of being read.

`npm run handoff -- --base <commit>` packages a commit range instead of the
working tree.


## Browser and deployment isolation

For Docker runs that use Chromium, configure the [Playwright seccomp profile](https://playwright.dev/docs/docker#crawling-and-scraping) for the installed Playwright version. Keep the non-root image user and Chromium sandbox enabled. Pass the local profile with `docker run --security-opt seccomp=/path/to/profile.json`, or add the same setting under the service's `security_opt` in a Compose override. On Docker Desktop, Chromium failed to start with the default profile and rendered a fixture successfully with the Playwright profile.

Use a dedicated browser environment with outbound firewall rules that deny private, loopback, and link-local destinations. Enforce this at any proxy that resolves destination names on the browser?s behalf. Browser routing and DNS prechecks do not pin Chromium connections or cover every redirect. The HTTP provider transport validates redirects and checks DNS addresses when connecting.

Run the Linux installer from a verified, root-owned release. For a rerun with an existing service-owned checkout, set `CRAWL_JOB_TRUSTED_UNIT` to the unit from that trusted release. The unit and its parent directories must be root-owned and must not be group- or world-writable. On first install, configure `/etc/crawl-job/env` before running a production crawl.

The evaluator omits contact details by default. Set `JD_EVALUATOR_SHARE_CV=true` only when you intend to send the full CV to the configured model provider.
