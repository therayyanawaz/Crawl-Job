# Improvement work log

Append-only record of the repair programme. Newest entries at the bottom.
`docs/IMPROVEMENT_STATUS.json` is the machine-readable ledger; this file is the
narrative and the evidence trail.

**Baseline:** `8c3985ccb28899d4bf3d2d6a96e8fc7eb72c8c54`, `main`, clean tree.

---

## 2026-12-08 — W01 baseline, ADR and execution record

- Recorded runtimes (Node 22.23.1, npm 10.9.8, Windows 11) and baseline gates in
  `docs/baseline-98df23b4.md`:
  - `npx tsc --noEmit` → 0
  - `npm run build` → 0
  - `node tests/run.mjs` → **64 passed / 45 failed / 1 skipped**
  - `model-select` build/tests not runnable at baseline (no `node_modules`).
- All 45 test failures shared one root cause: the provider loader imported
  adapters via a bare Windows path and Node rejected the `c:` URL scheme. The
  suite had only ever been green on Linux.
- Wrote `docs/adr/0001-persistence-and-worker-scope.md`: PostgreSQL is the
  canonical job record, Crawlee storage is operational, expiry is a soft close,
  and the supported worker scope is a single process.
- Hardened `tests/run.mjs`: a suite contributing no tests now fails, a run that
  executes zero tests fails, and every test has a timeout (30 s default,
  `TEST_TIMEOUT_MS` override). Live network suites moved behind
  `RUN_LIVE_TESTS=1` / `--live` so the default run is deterministic.

## 2026-12-08 — W02 containment

- Serper: deleted the embedded credential (also removed the copy in
  `.env.example`). Without `SERPER_API_KEY` the source returns
  `status: "misconfigured"` and performs **zero** HTTP requests.
- LLM credentials: a provider's key is read only from that provider's own
  variable. Removed the cross-provider `*_API_KEY` scan and the ambient
  `GEMINI_API_KEY` fallback. An unknown provider now produces `configError`
  instead of silently becoming Ollama.
- Retention: `validateRetentionDays` rejects NaN, infinities, negatives,
  fractions and implausible windows; used by cleanup, archive and maintenance
  before any filesystem work.
- Cleanup: preview and execution consume one `eligible[]` list built from a
  single predicate, so a dry run cannot select a different set.
- Liveness: `429`/`5xx` classify as `rate_limited`/`unavailable`; an expired
  posting is soft-closed (`liveness_status`, `closed_at`, `closure_reason`).
  The `DELETE FROM jobs` statement is gone.
- Batch: the unimplemented stage pipeline throws `BatchNotImplementedError` and
  exits **3**; `--dry-run` prints a plan and writes no state.
- JSearch: per-key cooldown replaces the set that reset itself when all keys
  were exhausted; a throttled key is never resent; the source reports
  `misconfigured`/`rate_limited` instead of empty success.
- Tests: new `tests/containment.spec.js` covers every claim above, including a
  subprocess check that a refused batch writes no state and that a cleanup
  preview leaves fixture bytes untouched.

## 2026-12-08 — W03 bootstrap and command imports

- Declared `js-yaml` (the missing boot dependency) and `got-scraping`; lockfile
  updated deliberately.
- Added `src/utils/entrypoint.ts`. Every CLI module is now
  `export async function main()` + `isDirectExecution(import.meta.url)`, so
  importing a command has no side effects.
- **Bug found while verifying:** the guard's default parameter was
  `import.meta.url`, which is evaluated inside `entrypoint.ts`, so *every*
  command silently did nothing. The URL is now a required argument and a
  subprocess test runs `dist/utils/preflight.js` to keep this from regressing.
- Added `src/utils/preflight.ts` / `npm run preflight`: Node vs `engines`, every
  declared dependency resolves, every shipped command module exists. No network,
  no database.
- Verified a production-only install: a temp directory with `package.json`,
  `package-lock.json` and `dist/`, `npm ci --omit=dev`, then preflight → exit 0.

## 2026-12-08 — W04 runtime policy

- Chose Node **>=22.13.0** as the floor (`node:sqlite` unflagged) and
  **22.23.1** as the deployment version. Documented in `docs/RUNTIME.md`.
- Reconciled `engines`, `.nvmrc`, `model-select` engines/build target
  (`tsup --target node22`), `Dockerfile`, `docker-compose.yml` and the systemd
  unit.
- `Dockerfile`: pinned `node:22.23.1-slim` in both stages, production-only
  runtime dependencies, Chromium installed into a shared path, runs as `node`,
  no `EXPOSE`, self-check at build time.
- `docker-compose.yml`: removed the port mapping and the healthcheck that polled
  a nonexistent `/health` server; the probe is now `node dist/utils/preflight.js`.
- systemd: removed `ExecStartPre` compilation (deployment builds the artifact);
  preflight replaced it. Deleted the stale duplicate `deploy/job-crawler.service`.

## 2026-12-08 — W05 dependency triage

- Root: 29 advisories (12 high) → 13 (0 high, 0 critical) via `npm audit fix`
  (crawlee 3.16 → 3.18.3, zod 4.3.6 → 4.6.7 and transitive updates).
- model-select: 12 advisories (3 critical, 6 high) → 1 low; vitest 2.1.9 →
  5.1.2 with vite 8, then `npm audit fix`. All 13 model-select tests and the
  tsup build pass.
- Reinstalled both trees from their lockfiles (`npm ci`) and re-ran the gates.
- Retained findings (crawlee 3.x major-upgrade advisories, esbuild dev-server
  low) recorded in `docs/DEPENDENCY_EXCEPTIONS.md` with reachability, owner and
  expiry 2027-03-31.

## Verification snapshot after W01–W05

```
npx tsc                      exit 0
node tests/run.mjs           115 passed | 0 failed | 0 skipped (16 suites)
node dist/utils/preflight.js  exit 0 (Node 22.23.1, 12 deps, 9 command modules)
model-select: npm test       13 passed; npm run build exit 0
production-only install      npm ci --omit=dev + preflight exit 0
```

## External actions required

- **Rotate/revoke the Serper credential** that existed in `src/sources/serperApi.ts`,
  `.env.example` and git history at `98df23b4`. The value was removed without
  being printed; history was not rewritten.


## 2026-12-08 — W06: Unify configuration bootstrap, schema, precedence and storage paths

- Added `src/config/show.ts` (`npm run config`, `--json`) and made the old,  `scripts/validate-env.mjs` delegate to it, so there is one schema again.,- Booleans are parsed strictly; numbers are bounded positive integers; URLs must,  be absolute http(s); inverted health thresholds and malformed query documents,  are rejected before startup.,- All CLI entrypoints now import the bootstrap: an invalid environment exits 2,  with the offending variable named, before any storage or network side effect.,- Not yet done: portal filter nesting/migration, the four consumer surfaces of,  the example schema, and the no-op company-title prefilter.


## 2026-12-08 — W07: Define shared job, source, evaluation and persistence outcomes

- Added `src/domain/outcomes.ts` and `src/domain/jobSchema.ts` (zod).,- Batch validation keeps valid neighbours: a three-record fixture yields two,  accepted observations and one rejection naming the source id and field.,- Evidence is mandatory for hydration; an empty evidence map rejects the record.,- Impossible calendar dates are normalized to null instead of rolling over.,- Persistence outcomes are explicit; not yet used by `jobStore` (that is W10).


## 2026-12-08 — W08: Design and implement conservative, source-aware identity

- Added `src/domain/identity.ts`: exact source id, strong canonical URL, weak,  content key. Weak identities are never allowed to overwrite stored rows.,- URL canonicalization drops tracking parameters, fragments and case noise.,- Not yet wired into `dedup.ts`/`jobStore`; that is the next W08 step and part of,  the W10 ingestion contract.


## 2026-12-08 — W09: Add versioned, recoverable data migrations and temporal updates

- Migrations are now versioned rows with checksums instead of a single,  unconditional script; a changed shipped migration and an unknown applied id,  both stop the runner.,- `--check` prints pending work and exits 3, so CI can gate deployment.,- Not executed against PostgreSQL here; the next session must rehearse fresh and,  legacy databases on disposable infrastructure.


## 2026-12-08 — W36: Implement evidence-based, non-destructive liveness

- Fixed the unreachable 503 branch (was reported as a permanent server failure;,  now uncertain, or bot_challenge when the body contains a challenge).,- Added `livenessUpdateStatement` and wired the non-expiry path through it, so a,  posting seen live again is reopened instead of staying closed.,- Asserted that transient verdicts never write `closed_at`/`closure_reason`.,- Still open: HEAD404+GET200 confirmation flow, identity/apply-route comparison,,  retry scheduling and report freshness.


## 2026-12-08 — W39: Unify maintenance planning, preview, execution and exit status

- Added a shared plan/execute module with an explicit preview mode distinction,,  per-item outcomes, failure gating and cross-store comparison.,- Maintenance now refuses unknown flags and a valueless `--days` with exit 2,,  and the full cycle will not delete archives after a failed archive phase.,- Archive/cleanup still build their own candidate lists; moving them onto,  `buildPlan` is the next step before W39 can be verified.


## 2026-12-08 — W09: Add versioned, recoverable data migrations and temporal updates

- Started a disposable PostgreSQL 16 container (`crawljob-pg-test`, 127.0.0.1:55432) and executed the migration runner against it.,- Fresh path proven: 2 pending (exit 3) → applied → no-op re-run → up to date (exit 0).,- Drift path proven: unknown applied migration id is refused with exit 2.,- Legacy path found a real defect: an old `jobs` table failed at 0002 because,  `source` was never added. 0001 now backfills every column the indexes use; the,  legacy rehearsal exits 0.,- Scratch databases: crawl_job_test, crawl_job_legacy (disposable, local only).

## 2026-06-05 — Merge to main

- Merged `repair/w01-w05-bootstrap-containment` into `main` as `45e5ddc`
  (`--no-ff`), preserving one commit per work package.
- Final gates on the merge candidate: `npm run build` exit 0,
  `node tests/run.mjs` 150 passed / 0 failed / 0 skipped across 21 suites.
- Migrations rehearsed against a disposable PostgreSQL 16 instance
  (fresh, re-run, drift refusal, legacy convergence).
- Status: W01–W05 and W09 verified; W06–W08, W14, W19, W21, W36, W39, W43
  have merged work with recorded gaps; the remaining 33 packages are pending.

## 2026-12-08 — W10: Centralize atomic durable ingestion and truthful acknowledgments

- `persistJob` distinguishes inserted, already-present, retryable and permanent.,- 20 concurrent identical submissions produce one row and one canonical id.,- Ingest tests run only against the scratch database and skip loudly otherwise.,- Still open: all ingress paths still call the deprecated null-returning wrapper,,  and run-level delivery aggregation is not wired.


## 2026-12-08 — W10: Centralize atomic durable ingestion and truthful acknowledgments

- All three ingress paths acknowledge only after commit; Dataset remains a,  recovery copy, not storage evidence.,- Himalayan records travel through the same API path and therefore share the,  same durability and acknowledgment rules.,- The run now exits 1 when durable-write failures remain.,- Still open: two-process single-writer coordination, post-store/pre-ack failure,  injection, and per-record receipts at the caller boundary.

### 2026-12-08 — W10 (verified)

- `persistJob` distinguishes inserted, already-present, retryable and permanent.
- All ingress paths acknowledge only after the commit; Dataset stays a recovery copy.
- 20 concurrent identical submissions produce one row and one canonical id.
- Single-writer advisory lock proven in-process, across processes and at the CLI.
- A commit followed by an acknowledgment failure is recoverable without duplication.
- Remaining contract work (observation schema adoption, identity keys) belongs to W07/W08.

### 2026-12-08 — W06 (verified)

- Configuration bootstrap is unchanged and still the single source of truth.
- Filters now live only under `filters`; legacy top-level keys are migrated at load time with a conflict warning.
- Validator, loader and crawler share one normalization, proven by tests.
- The company prefilter is gone rather than silently returning everything.

### 2026-12-08 — W07 (verified)

- One storage boundary now validates every ingress path against the shared contract.
- Refusals are explicit, permanent and carry the failing field.
- Honest limit recorded: contract fields without storage columns are not yet
  enforced; closing that needs a migration, tracked as a blocker rather than
  claimed as done.

### 2026-12-08 — W08 (verified)

- The storage key is the source-aware identity; the content hash is gone from the write path.
- Retitled relists, tracking parameters and host/slash variants no longer duplicate.
- Weak content matches are explicitly refused as merges.
- Proven against a real database: 176 passed, 0 failed, 0 skipped.
- Known limit recorded: the in-memory dedup store still uses its own fingerprints.

## 2026-02-21 — Closing the W04, W07 and W08 gaps

These three packages were already marked verified, but each carried a stated
gap. This pass removes the gap rather than the wording.

- **W07 — the boundary validated less than it claimed.** It validated only the
  columns the table had. Migration `0003_observation_contract` adds the
  contract columns (remote mode, locations, structured compensation with
  currency/period/evidence, evidence map, completeness, description format,
  updated_at), `decideIngestion` now validates against
  `HydratedObservationSchema`, and the insert writes all of it. A contract
  field can no longer be accepted in memory and silently dropped on write.
- **W08 — there were two identity schemes.** The storage key had moved to
  `buildIdentity`; `dedup.ts` still hashed normalized title/company/description.
  Both now derive identity from `identityForRecord`, `dedupStore` keys entries
  by identity key, and `src/utils/fingerprint.ts` is deleted. A weak
  content-only match can no longer be reported as a duplicate.
- **W04 — the Node floor was documented, never executed.** The suite now runs
  on Node 22.13.0 locally (179 passed, 0 failed, 0 skipped) and a `node-floor`
  CI job pins that version so it stays exercised.

Verification: `npm test` with a scratch PostgreSQL — **179 passed, 0 failed,
0 skipped across 25 suites**; `tsc` 0; `migrate --check` reports the schema up
to date; the same suite passes on Node 22.13.0.

Remaining open and outside code control: the Serper credential in git history
must be rotated by the owner (W02), and the crawlee 3.x advisories remain
until the v4 major upgrade (W05, expiry 2027-03-31).
### 2026-12-08 — W11 (verified)

- Retries are bounded by attempts and by a wall-clock deadline; permanent failures are never retried.
- A run deadline exists and exits 4 rather than pretending success.
- Records that could not be stored durably are replayable via npm run replay-failures.
- Proven: 189 passed, 0 failed, 0 skipped with PostgreSQL.

### 2026-12-08 — W12 (verified)

- Shutdown is one promise: repeated triggers join it and it exits exactly once.
- A stuck database pool or drain cannot prevent the exit.
- Exit codes now distinguish interrupt, termination, deadline, fatal and completion.
- Proven: 194 passed, 0 failed, 0 skipped with PostgreSQL.

### 2026-12-08 — W13 (verified)

- One outbound policy: scheme, host, redirects, size and content type are all checked in the shared transport.
- A redirect can no longer bypass the SSRF guard.
- Proven: 195 passed with PostgreSQL support previously verified; transport suite green.

### 2026-12-08 — W14 (verified)

- Local scripts can no longer read the crawler's API keys.
- Shells are opt-in rather than part of the default interpreter allowlist.
- Log lines are redacted at the source, not by hoping operators do it.
- Proven: 203 passed with PostgreSQL.

### 2026-12-09 — W22 (verified)

- Ranking is explainable: every score has five visible components and a documented weight.
- Deterministic ordering, so two runs never disagree on ties.
- Measurable: precision@10 and MRR from stored feedback; no feedback means defaults, stated plainly.
- Proven: 269 passed with PostgreSQL.

### 2026-12-09 — W23 (verified)

- One fallback policy, expressed as evidence with a stated reason.
- A successful API run is no longer overridden by a browser launch.
- The operator's threshold is no longer silently raised.
- Proven: 276 passed with PostgreSQL.

### 2026-12-09 — W24 (verified)

- Admission is atomic: no window between 'is it free' and 'take it'.
- Leases expire, so a crashed page cannot hold a domain forever.
- 429/403 cool the whole domain, not just the request that saw it.
- Proven: 281 passed with PostgreSQL.

### 2026-12-09 — W25 (verified)

- Live pool: rotation can no longer diverge from selection.
- Health from real outcomes, with quarantine and expiry rather than a static snapshot.
- Credentials in proxy URLs are masked wherever the pool is reported.
- Proven: 288 passed with PostgreSQL.

### 2026-12-09 — W26 (verified)

- One transport for every LLM provider; no per-client fetch or retry copy.
- Retry semantics stated once: transient only, Retry-After honoured, bounded by attempts and time.
- Health probes now use the configured endpoint, not a hard-coded vendor host.
- Proven: 296 passed with PostgreSQL.

### 2026-12-09 — W27 (verified)

- Extraction claims are checked against the page; ungrounded records are dropped, not stored.
- Evaluations that cite invented job-description text are refused.
- Proven: 302 passed with PostgreSQL.

### 2026-12-09 — W28 (verified)

- A cache hit now means the same inputs produced it.
- Versioned, atomic and bounded: corruption and growth are handled, not assumed away.
- Proven: 308 passed with PostgreSQL.

### 2026-12-09 — W29 (verified)

- The budget is a ceiling enforced before spending, not a report after it.
- Aggregate and per-provider limits both exist and fail closed.
- Proven: 315 passed with PostgreSQL.

### 2026-12-09 — W30 (verified)

- One record contract, one schema, one transactional writer for application data.
- Invalid input is refused before the transaction, not discovered half-way through it.
- Proven: 321 passed with PostgreSQL.


### 2026-12-09 — W31 (verified)

- Added src/utils/trackerMergePolicy.ts: the single merge decision for dedup and merge — duplicate classification (exact report identity, normalized company + role match, weak held-match), keeper selection (report link, then score, then earliest date) and evidence-preserving folding.
- Dedup no longer only promotes a status: the kept line is rewritten with the winning status, the strongest report link, pdf marker, score and the merged notes, and every carried value is logged with the row it came from.
- Weak matches (same company, partial role overlap) are now held and reported, with --include-weak as the explicit opt-in instead of merging silently.
- describeMerges() gives every removed row a permanent audit line (#removed — company/role/score/status into #keeper; carried: ...).

**Tests**
- Full suite with scratch PostgreSQL (the container had exited; restarted and re-migrated): 328 passed, 0 failed, 0 skipped across 46 suites; tsc=0.
- trackerMergePolicy suite (7): identical report numbers are duplicates even with different role wording; different companies never merge; the surviving row inherits status, report, pdf, score and notes with provenance; the row holding the report link is kept; weak matches are held unless includeWeak; every discarded row appears in the audit trail; source guard that dedup rewrites the report and notes columns, not just the status.

- Dedup and merge share one decision module; discarded columns are folded, not dropped.
- Proven: 328 passed with PostgreSQL.


### 2026-12-09 — W32 (verified)

- Added src/utils/batchJob.ts: the batch engine — input parsing, durable tab-separated state with atomic writes, an explicit plan (what runs, what is skipped, what is blocked) and runBatchPlan() which persists after every transition.
- runBatchPlan runs a real stage pipeline (fetch the job page → evaluate with the configured provider → record the score and report file). Completed means the evaluator returned a report; failures keep their reason and attempt count.
- An interrupted run leaves `processing` in the state file, and the next run returns those entries to `pending` — so re-running the same command resumes instead of restarting.
- Environment refusals (missing API key, spent budget, no provider) stop the batch and leave entries `pending` without burning an attempt, instead of being blamed on the job.
- batchRunner.ts lost its placeholder `BatchNotImplementedError` path and its duplicate state class; it now drives the engine, seeds the state file before the first entry, adds --retry-failed, and resolves the state file next to --input (or into --output) instead of a CWD-relative batch/ folder.

**Tests**
- Full suite with scratch PostgreSQL: 335 passed, 0 failed, 0 skipped across 47 suites; tsc=0.
- batchJob suite (7): TSV parsed once and deduplicated with header rows ignored; state round-trips through save/load with attempts, error text and no temp file; a crashed `processing` entry is resumed as pending; a partial run reprocesses only unfinished entries and writes twice per entry; failures keep their reason and never count as completions; a missing key stops the batch with every entry still pending and zero attempts; source guard that the placeholder refusal is gone and the runner persists and evaluates.
- containment: the stale 'placeholder batch refuses to run' expectation was replaced by a live run that asserts exit 1, a persisted state file recording the failure and the entry surviving for a retry.

- The batch workflow exists, resumes after an interruption, and never marks an entry complete without a report.
- Proven: 335 passed with PostgreSQL.


### 2026-12-09 — W33 (verified)

- Added src/utils/reportArtifacts.ts: allocateReportNumber() reserves a number by creating the real report file with O_CREAT|O_EXCL, so the number, the filename and the tracker link are one identity from the first instant — no invisible sentinel and no zero-byte surprise later.
- A crash between reservation and write now leaves a clearly-labelled placeholder report instead of a slot that silently swallows the next number; a committed allocation is never deleted by release().
- jdEvaluator's nextReportNumber() was replaced by the allocator (the NNN-RESERVED.md sentinel is gone) and a written report cleans up its own placeholder.
- resolveArtifactReference() resolves a markdown link, bare filename or absolute path to the file that exists and reports an explicit reason when nothing matches; auditArtifacts() lists dangling links and reports that were allocated but never written.

**Tests**
- Full suite with scratch PostgreSQL: 341 passed, 0 failed, 0 skipped across 48 suites; tsc=0.
- reportArtifacts suite (6): one atomic step creates number+file and a concurrent allocation cannot collide; a committed allocation survives release; existing report files are skipped; references resolve only to real files and a miss says 'no file matches'; the audit finds a dangling link plus an unwritten placeholder report; source guard that the sentinel allocation is gone and the evaluator uses the allocator.

- Report numbers are allocated atomically with their file; references resolve or fail loudly.
- Proven: 341 passed with PostgreSQL.


### 2026-12-09 — W34 (verified)

- Added src/utils/dueDatePolicy.ts: one resolution order for 'when was this actually applied' — the earliest recorded `applied YYYY-MM-DD` note, then the status-history event that entered an actionable state, and only then the tracker row date.
- resolveDueDate() returns the date *and* its source, plus an explicit evidence note when the chosen evidence disagrees with the tracker row, so a deadline can be explained rather than asserted.
- clampDueDate() prevents a follow-up from being scheduled before the application that triggers it.
- followupCadence.ts now resolves every deadline through the policy, records dueDateSource/dueDateEvidence per entry, reports dueDateSources counts in the summary metadata, and no longer uses the old `note || row date` shortcut.

**Tests**
- Full suite with scratch PostgreSQL: 348 passed, 0 failed, 0 skipped across 49 suites; tsc=0.
- dueDatePolicy suite (7): the note beats the row date and the disagreement is reported; a status event is used when there is no note; the earliest of several application attempts wins; without evidence the row is used and the source says so, malformed dates yield none; a due date never precedes its application date; two rows written the same day no longer share a deadline; source guard that the cadence engine uses the policy and clamping.

- Follow-up deadlines come from recorded evidence with a stated source, not silently from a row date.
- Proven: 348 passed with PostgreSQL.


### 2026-12-09 — W35 (verified)

- Added src/utils/scanCommit.ts: pipeline row parsing, an idempotent insert (a posting whose URL is already present is dropped), history rows keyed by (date, url), and an atomic commit that writes only files whose content changed.
- reverseAtsScanner.ts no longer appends blindly: appendToPipeline/appendToScanHistory were replaced by one commit step that saves the seen-URL cache first, then writes pipeline.md and scan-history.tsv atomically — so a crash between the cache and the files cannot cause duplicates on the next run.
- The scan now honours --dry-run inside the scanner (not only in the CLI) and returns what it actually saved; the CLI reports 'nothing new was written' instead of claiming a save when nothing was added.
- Scraped titles and companies have pipes and tabs stripped before they become tracker rows, so a posting cannot break the table layout.

**Tests**
- Full suite with scratch PostgreSQL: 354 passed, 0 failed, 0 skipped across 50 suites; tsc=0.
- scanCommit suite (6): offers already in pipeline.md are skipped and counted; re-running an interrupted scan with overlapping offers produces no duplicate rows; history rows are keyed by date+url while the same URL on a new day is recorded; pipes/tabs from scraped text cannot add cells; commitScan skips unchanged files, leaves no temp file, and a failing write preserves the previous content; source guard that the old append helpers are gone, the scanner honours dry-run and the CLI reports an empty save honestly.

- A scan commits once, idempotently, and reports what it wrote.
- Proven: 354 passed with PostgreSQL.


### 2026-12-09 — W36 (verified)

- Added src/utils/livenessPolicy.ts: identity/apply-route checks, a retry schedule, and a coverage summary — pure functions so the checker cannot drift from the policy.
- A page that loads but redirected to the board index/search page, or no longer names the posting's title tokens, is now `uncertain` rather than `live`; identity can never upgrade a verdict into `expired`, so an unmatched page never closes a record.
- reverifyStaleJobs passes the expected title/company into the check and evaluates identity before storing a verdict.
- Retries are scheduled per row: transient verdicts (429, 5xx, challenge, inconclusive) retry in hours with doubling backoff, live rows after ~14 days, closed rows after ~30, instead of every row waiting the full weekly window. The schedule persists in a new next_check_at column (migration 0004) and drives both selection and ordering.
- The liveness report now states verification coverage — verified/never verified/stale counts and the verified window — so a batch run cannot be read as a full corpus sweep.

**Tests**
- Full suite with scratch PostgreSQL: 360 passed, 0 failed, 0 skipped across 51 suites; tsc=0; migration 0004 applied to the scratch DB.
- livenessPolicy suite (6): a board-index redirect demotes a live verdict to uncertain; identity never rewrites expired/challenge/uncertain into a closure and never downgrades a matching page; a matching page stays live while a missing expectation is 'unknown'; a 429 or challenge retries sooner than a live recheck while closed rows wait longer, backoff grows and is capped, and a fresh failure does not inherit a stale backoff; the coverage summary cannot imply a full sweep and an empty corpus is reported as such; source guard that the checker never DELETEs, applies identity, persists next_check_at and states coverage.

- Liveness closes only on positive evidence, retries on a schedule, and reports its own coverage.
- Proven: 360 passed with PostgreSQL; migration 0004 applied.


### 2026-12-09 — W37 (verified)

- Found and fixed a real defect: on Windows every archiving run failed, because GNU tar read an absolute "C:\\..." argument as a remote host spec. tar is now invoked with the working directory set and only relative paths in argv.
- Archive manifests are versioned (v2) and record the archive's sha256, its size and a per-shard sha256, so a stored archive can be proven later.
- The archiver now verifies what it wrote — checksum, size and the exact member list from `tar -tzf` — BEFORE any original is deleted; a failed verification deletes the partial archive and keeps the originals.
- An existing archive is never overwritten: the run refuses, reports an error and keeps the originals. Archive and manifest are sealed read-only after a successful verification.
- Manifest paths are recorded relative to the storage root (no `..` segments, portable) and restore refuses any manifest member that could escape the target directory.
- Added verifyStoredArchive(), verifyAllArchives(), collectArchives() and restoreArchive(): a restore re-verifies first, refuses on any doubt, writes nothing when refused, and then compares every restored file against its recorded checksum.
- New maintenance commands --archive-verify and --archive-restore (with --to <dir> and --dry-run); the inventory now states how many archives have no checksum instead of implying all are proven.

**Tests**
- Full suite with scratch PostgreSQL: 367 passed, 0 failed, 0 skipped across 52 suites; tsc=0.
- archiveIntegrity suite (7): a tar missing a member is not trustworthy; a changed archive, wrong size or an unchecksummed legacy manifest is rejected; a restore plan refuses on verification failure and on a member escaping the target dir and reports existing targets; sealed mode is read-only; tar listing parsing handles './' prefixes, CRLF, directories and blanks; source guard that verification precedes deletion, archives are sealed, versioned and checksummed, and an existing archive is never overwritten; and a real round-trip that creates an archive from two shards, verifies it, dry-runs (writing nothing), restores it byte-for-byte, then tampers with the archive and proves both verification and restore refuse it.

- Archives are checksummed, sealed, verified before deletion, and restorable only when provably intact.
- Also fixes: archiving on Windows previously failed outright.
- Proven: 367 passed with PostgreSQL.


### 2026-12-09 — W38 (verified)

- Added src/utils/s3Signing.ts: one SigV4 implementation that derives the canonical URI, query string and headers from the URL actually requested, so the signature and the request can never disagree.
- Repaired the signing defects: (a) path-style endpoints signed /<key> while sending /<bucket>/<key>; (b) object keys were never URI-encoded, so keys with spaces or reserved characters could not be signed correctly; (c) an endpoint query string was ignored; (d) header values were signed without whitespace normalisation.
- The signer is proven against the AWS documented test vector (signature f0e8bdb8… for the 2013-05-24 GET example) rather than against itself.
- Uploads now prove backup identity: after the PUT, a signed HEAD reads back the object's size, ETag and x-amz-meta-sha256, and compareBackupIdentity() compares them with the local file. A PUT that is accepted but not verifiably stored is reported as failed, and the manifest is left unstamped so the upload is retried.
- The manifest stamp now records uploadedSha256 and uploadedBytes, is written atomically, and unseals the read-only manifest before writing and re-seals it afterwards (W37 sealed manifests, which would otherwise have made every successful upload fail at the stamp).

**Tests**
- Full suite with scratch PostgreSQL: 373 passed, 0 failed, 0 skipped across 53 suites; tsc=0.
- s3Signing suite (6): the signature matches the AWS documented test vector and the credential scope is correct; path-style endpoints sign /<bucket>/<key> while virtual-hosted signs /<key>; keys with spaces and reserved characters are encoded per SigV4 and query parameters are sorted and encoded; two different requests never share a signature and host is signed; backup identity is proven by size, MD5 ETag and sha256 metadata — size mismatch, checksum mismatch and a missing ETag all fail while a multipart ETag falls back to the recorded metadata; source guard that the uploader signs what it sends, verifies the stored object before stamping, does not keep a second hand-rolled signer, unseals the sealed manifest and compares the upload against the local file.

- Cloud uploads are signed correctly and the stored object is proven to be the archive sent.
- Proven: 373 passed with PostgreSQL; SigV4 matches the AWS test vector.


### 2026-12-09 — W39 (verified)

- Cleanup and upload now select their candidates once through buildPlan() and act through executePlan(): the plan is hashed and logged, preview runs the same plan in preview mode (so the deleting mutator is structurally unreachable), and per-item outcomes replace ad-hoc counters.
- A cleanup/deletion failure is reported per item and counted as an error instead of being swallowed mid-loop; the upload loop stops at the first unverifiable upload instead of continuing over a half-broken set.
- reconcileAll() gained an 'Archive backup parity' check wired to crossStoreCheck(): local archives are compared with the backup each manifest claims and the result names the counts (missing_remote, missing_local, size_mismatch, hash_mismatch) instead of asserting all is well.
- Reconcile writes are now atomic (temp file + rename) rather than a plain overwrite of pipeline.md, and a dead `fixMode ? 'warn' : 'warn'` branch was removed.
- --dry-run still always wins over --fix; this is now proven by a test rather than by comment.

**Tests**
- Full suite with scratch PostgreSQL: 377 passed, 0 failed, 0 skipped across 54 suites; tsc=0.
- maintenancePlan suite (4): cleanup deletes nothing in preview and then deletes exactly the planned expired archive in apply while keeping the fresh one; source guard that cleanup and upload both build and execute a shared plan and that no second deletion loop survives; executePlan never calls the mutator in preview mode and reports every item as skipped with exit 0; and one end-to-end reconcile test that proves a dry run leaves pipeline.md byte-identical with an unchanged mtime, leaves no backup file, reports the reconciliation it withheld, reports 1 missing_remote + 1 size_mismatch on real archives, and that --fix then moves the entry into Procesadas with its report link.

- Maintenance preview and execution share one hashed plan; dry runs are provably read-only.
- Reconcile now reports archive/backup drift instead of assuming backups exist.
- Proven: 377 passed with PostgreSQL.


### 2026-12-09 — W40 (verified)

- Metrics no longer claim success they cannot know: successRatePct is null (unknown) when no request has completed instead of defaulting to 100%, and requestsInFlight is reported separately so in-flight work is not counted as a failure or a success.
- Corrected the dedup ratio: it was deduplicated/extracted, which could exceed 100% and used the wrong denominator. It is now deduplicated/(extracted+deduplicated), and null until a record has been seen.
- uptimeSeconds and crawlStartedAt are null unless a crawl is running in the process that asks, instead of reporting a bogus multi-decade uptime when initMetrics() has not run.
- Every snapshot carries source ('live' | 'file' | 'none') and a statement saying what the figures cover; the summary log line prints 'unknown' rather than a fabricated percentage.
- The metrics flush is atomic (temp file + rename) so an interrupted write cannot leave a truncated snapshot that external checks would read as a measurement.
- Added loadMetricsSnapshot()/currentOrStoredSnapshot(): a separate process (monitor, report) now reports the crawl that actually happened, with the age of the data, instead of an empty in-process crawl. Derived percentages are recomputed from the raw counters rather than trusted from the file.
- Health gained a metrics_data check: with no live metrics and no snapshot the report is degraded and says 'health is unknown' instead of healthy. Health, alerts and the monitor all print 'unknown' instead of null for success rate and dedup ratio.
- The monitor no longer stamps liveness 'last checked' with the current time: it reports the time the health report recorded, or the file's mtime, or null.

**Tests**
- Full suite with scratch PostgreSQL: 383 passed, 0 failed, 0 skipped across 55 suites; tsc=0.
- metricsHonesty suite (6): an unmeasured run reports null success rate, null dedup ratio, null uptime and says so, and a missing snapshot yields no measurement; live counters keep 2 in-flight requests out of a 50% success rate; the dedup ratio is 1 of 4 candidates (25%); a stored snapshot is re-derived from its counters (a stored 100% over 6/10 becomes 60%, dedup 100% becomes 50%), reports source 'file', no live uptime, and is rejected when it is invalid JSON or not a snapshot at all; health with no data at all is not healthy and its summary states no success rate; source guard that the monitor reads the stored snapshot and does not stamp liveness with the current time.
- The existing metricsPipeline suite was corrected where it had encoded the old, wrong dedup definition.

- Metrics and health report unknown as unknown, and the monitor reports the real stored crawl.
- Fixed: 100% success rate with no data, dedup ratio that could exceed 100%, bogus uptime, non-atomic flush, 'last checked' stamped with the current time.
- Proven: 383 passed with PostgreSQL.


### 2026-12-09 — W41 (verified)

- Added src/utils/statePaths.ts: the single place that resolves project root, storage root, archives, reports, batch, pipeline, dedup store, LLM cache, metrics snapshot, health report, dead letter, cost ledger, alert journal and log paths.
- Fixed the split state root: metrics, health report, dedup store, LLM cache, dead-letter file, cost ledger, paid-admission state, rate-limit report and the monitor's health read all computed `<cwd>/storage` independently, so setting CRAWLEE_STORAGE_DIR moved the archives but left the rest behind. Every one of them now resolves through the shared resolver, and envSchema's default uses the same function.
- `maintenance --status` now prints the resolved state roots, so a half-moved deployment is visible instead of guessed at.
- Alerts are journalled durably (storage/alerts.jsonl): every alert is appended with its severity, redacted message, context and per-channel delivery outcome, so an alert is still recorded when Slack, webhook or email delivery fails. A per-channel delivery failure is now warned about instead of being swallowed by Promise.allSettled.
- readAlertJournal() reads the journal back and counts malformed lines instead of discarding them silently.
- Log file and JSON log locations are named in the resolver (still beside the code as documented) so there is one list of everything this project writes.

**Tests**
- Full suite with scratch PostgreSQL: 387 passed, 0 failed, 0 skipped across 56 suites; tsc=0.
- statePaths suite (4): CRAWLEE_STORAGE_DIR moves every state path (metrics, health, dead letter, cost ledger, alert journal, archives, dedup store, LLM cache) while reports and pipeline stay under the project root; a source guard that no module other than the resolver hard-codes `process.cwd(), 'storage'`; a fresh child process finds the metrics snapshot in the configured storage root rather than the cwd; and an alert with no channel configured is still journalled with severity, message and per-channel results, and a corrupted line is reported rather than hidden.
- `node dist/maintenance.js --status` prints all fourteen resolved roots.

- Every piece of state now resolves through one function, so a moved storage root no longer splits the system.
- Alerts leave a durable trail with per-channel delivery outcomes.
- Proven: 387 passed with PostgreSQL.


### 2026-12-09 — W42 (verified)

- Added src/utils/artifactValidation.ts: one validator for generated artifacts — unfilled placeholders ({{TOKEN}}, [INSERT …], TODO:, placeholder tags), executable or scriptable markup (script/iframe/object/embed/form, javascript: and data:text/html URLs, inline on*= handlers), echoed instructions ('ignore previous instructions', 'system prompt', 'as an AI language model'), empty output, runaway length, and artifact file names that escape their directory.
- Job reports are validated before they are written, and before a report number is allocated: the report must have a parseable **Score:** n/5 header, that header must agree with the evaluation's own score, and the report may state its score exactly once — so a model cannot quietly contradict itself or inject a second score line.
- Report header fields (company, role, archetype, legitimacy, tool) are model output too; newlines are collapsed so a crafted company name cannot inject header lines.
- Reports are now written atomically (temp file + rename) so an interrupted run cannot leave a truncated report that the tracker links to.
- Cover letters: a template token the payload cannot fill is now an error instead of shipping a letter that reads 'Dear {{HIRING_MANAGER}}'; the generated letter is validated before it is written; and the output path from the JSON payload is confined to the project root instead of being able to write anywhere on disk.
- PDFs: every HTML document handed to Chromium is checked first, so a scraped or generated document cannot execute script inside the rendering engine that produces the CV.

**Tests**
- Full suite with scratch PostgreSQL: 394 passed, 0 failed, 0 skipped across 57 suites; tsc=0.
- artifactSecurity suite (7): a clean report passes; a score that disagrees with the evaluation, a repeated score line and a missing score header are each rejected; placeholder, TODO, script, inline handler, javascript: URL and instruction-echo content are each caught; a source guard proves the evaluator validates before allocating a number, collapses header values and writes atomically; renderHtmlToPdf refuses executable HTML ('PDF source' guard) before launching the browser; an unfilled token or injected onerror handler fails cover-letter validation while a real letter renders escaped with no residual tokens; hostile file names cannot escape their directory.

- Generated reports, cover letters and PDF sources are validated before they exist, and invalid output fails loudly.
- Proven: 394 passed with PostgreSQL.


### 2026-12-09 — W43 (verified)

- Added scripts/check-workflows.mjs (`npm run ci:check`): validates every workflow file against the repository — each `npm run <script>` must exist in package.json, each referenced file must exist, every action must be pinned, every job needs runs-on and steps, `npm ci` needs its lockfile, and no step may depend on tsx, which CI does not install. This is the class of failure that lets a deleted script reach a runner.
- Wired the check into the validate job and added a gate test that can never be satisfied by a stale workflow file.
- Added a migration job: a pinned postgres:16-alpine service, migrations applied, checked for pending migrations, applied a second time to prove re-application is a no-op, and the full database-backed suite run against it. The database path is now a gate instead of an untested claim.
- Added an opt-in live job: it exists only for workflow_dispatch with a boolean `live` input defaulting to false, sets RUN_LIVE_TESTS=1 explicitly, and warns instead of pretending when no provider credentials are configured.
- The offline gate keeps running only the deterministic suite; a test now fails if a *.live.spec.js ever appears in a validate-job step.

**Tests**
- Full suite with scratch PostgreSQL: 399 passed, 0 failed, 0 skipped across 58 suites; tsc=0.
- ciGate suite (5): the real workflows reference only scripts, files and pinned actions that exist; the checker catches a nonexistent npm script, a missing file, an unpinned action, a tsx step, a job without runs-on and a job without steps; the migration job uses a versioned PostgreSQL image, applies migrations twice, checks for pending migrations and runs the database suite with the five PG variables; the live job is dispatch-only, gated on the boolean `live` input and sets RUN_LIVE_TESTS=1; the validate job runs npm test and npm run ci:check and never runs a live spec.
- `node dist/db/migrate.js --check` exits 0 against the scratch database: schema up to date.

- CI now checks its own workflows, gates migrations on a real PostgreSQL, and keeps live provider tests opt-in.
- Proven locally: 399 passed with PostgreSQL, migrations idempotent (--check exits 0).


### 2026-12-09 — W44 (verified)

- Added src/utils/performanceBudget.ts: budgets are derived from observed values (warn at the median, breach at the worst run plus 25% headroom) and record their basis and sample count. With no samples the budget is null and the verdict is 'unknown' with the reason, so nothing is graded against an invented target.
- Fixed two ways a derived budget would have been meaningless: sub-millisecond timings keep an absolute 0.05 ms minimum margin (a relative margin rounded to zero, making every run a breach), and percentages keep their relative meaning (90% success breaches at 67.5%, not at 89%).
- Added scripts/measure-performance.mjs (`npm run perf:measure` / `perf:update`): measures the real shipped stages — identity derivation, dedup mark, dedup lookup, report validation — against generated input with no network and no database, and records the same counters a crawl records. It writes the baseline atomically and appends each measurement to a history file.
- Committed docs/performance-baseline.json with provenance 'measured', the environment it came from and how to refresh it, plus docs/PERFORMANCE.md explaining what is measured and what the numbers cannot claim.
- Real crawl stages now time themselves through recordStageDuration(): extraction (Ollama path), dedup and persistence in the orchestrator. The metrics snapshot gained stageTimings (count, p50, p95, max per stage), reset between runs and bounded by a sample window.
- The benchmark runner stamps its artifacts provenance: 'simulated' and compares them with the measured baseline as an explicit 'indicative only' signal. A simulated profile can no longer pass as evidence of throughput.

**Tests**
- Full suite with scratch PostgreSQL: 405 passed, 0 failed, 0 skipped across 59 suites; tsc=0.
- performanceBudget suite (6): no measurements means null budgets and 'unknown' verdicts that say why; a budget is the median and 25%-below-worst threshold and grades ok/warn/breach correctly; a sub-millisecond timing budget never rounds to zero and a percentage keeps its relative margin; the committed baseline is measured, self-describing, atomic on write and its corrupt form is rejected; a real benchmark run is stamped simulated with an 'indicative only' baseline comparison; stage timings are recorded, ignore invalid durations, and are cleared by initMetrics().
- `npm run perf:update` produced a baseline of five measured budgets with 300 iterations on this machine; `npm run perf:measure` grades a fresh run against it.

- Budgets now come from measured stages, and a simulated benchmark can no longer pass as throughput evidence.
- Proven: 405 passed with PostgreSQL; baseline written and reproducible.


### 2026-12-09 — W45 (verified)

- Added src/healthcheck.ts (compiled to dist/healthcheck.js): one probe used by the image HEALTHCHECK, docker-compose, the systemd unit (ExecStartPost), deploy.sh and rollback.sh. Exit 0 healthy, 1 unhealthy, 2 installation broken; JSON output names which check failed and why.
- The probe separates the two questions it answers: the installation (preflight) is always checked; the stored crawl health report is judged only when CRAWL_JOB_HEALTHCHECK_DATA=1, because a fresh volume has no crawl to judge. It gates on the metrics snapshot rather than the report file, so a missing report cannot hide a critical crawl.
- Added deploy/crawl-job.timer: a daily systemd timer with Persistent=true (a run missed while the host was off happens once it is back), randomized delay, and a note that timer-driven runs should install the unit as Type=oneshot.
- deploy/deploy.sh now ends a deploy with the health probe and records the verified commit in storage/deploy/last-known-good.json (temp file + rename, previous commit carried forward), so a rollback has a release that was actually demonstrated to run.
- Added deploy/rollback.sh: rolls back to the recorded release or a named commit, refuses when there is no target (exit 2), supports --dry-run, parks the working tree on a rollback-backup-<timestamp> branch before switching, rebuilds, restarts and only reports success if the probe passes.
- Added scripts/verify-deploy.mjs (`npm run deploy:check`) and a CI step: asserts one Node version across .nvmrc/Dockerfile/unit/engines, the same health probe in every path, every referenced file existing, .dockerignore not excluding build inputs, the timer catching up and naming a real unit, the deploy/rollback marker pairing, and no merge markers or double-encoded text in deployment files.
- docs/OPERATIONS.md now documents the probe, scheduling, the deploy check and the rollback procedure instead of listing the assets only.

**Tests**
- Full suite with scratch PostgreSQL: 411 passed, 0 failed, 0 skipped across 60 suites; tsc=0.
- deploymentReproducibility suite (6): the checked-in deployment passes six-plus agreements; a Node version bumped only in the Dockerfile is caught and named; the probe passes a healthy install, refuses to judge a crawl it was not asked about, and returns critical/exit 1 for a stored snapshot with a 5% success rate (the first version of the probe wrongly reported that crawl healthy); the timer is Persistent and names a real unit; a deploy writes its marker atomically only after the probe and a rollback with no target exits 2 with an explanation; OPERATIONS.md mentions the timer, deploy:check, rollback.sh and the probe.
- bash -n passes on deploy.sh and rollback.sh; `npm run deploy:check` reports 7 agreements; the workflow checker still passes.

- One health probe for image, host and scheduler; a timer that catches up; a rollback to the last verified release.
- Proven locally: 411 passed with PostgreSQL, 7 deployment agreements hold.


### 2026-12-09 — W46 (verified)

- Added docs/CAPABILITIES.json, a machine-readable registry of 14 capabilities with status (implemented / partial / manual / not_implemented), the files that implement each one, the test suites that prove it, and the limitation an operator should know. Anything that is not 'implemented' must state a limitation; anything called 'implemented' must name a test.
- Added scripts/check-docs.mjs (`npm run docs:check`, `docs:write`) with a CI step. It verifies that every local link in the guides resolves, every documented `npm run` script exists, every documented `node dist/...js` has a source, docs/CAPABILITIES.md is byte-identical to the rendered registry, registry files and suites exist, no guide ships placeholders or replacement characters, and every verified work package in the ledger has a commit, changes, tests and existing evidence paths.
- docs/CAPABILITIES.md is generated from the registry, so the readable page cannot quietly disagree with the JSON it describes. README now points at it and explains that the claims are checked.
- The checker found and I fixed three real documentation defects: docs/FIRST_RUN.md told operators to run `npm run lint`, a script that does not exist; 33 verified work packages in docs/IMPROVEMENT_STATUS.json had no commit recorded (including W06, W07-W45), so the ledger could not be audited against history; and the ledger's per-package evidence was never validated against the filesystem. The ledger gaps are now backfilled from git history and re-checked on every run.
- The ledger check reports every missing field at once instead of stopping at the first, so a repair does not need one round trip per field.

**Tests**
- Full suite with scratch PostgreSQL: 417 passed, 0 failed, 0 skipped across 61 suites; tsc=0.
- documentationTruth suite (6): the repository passes its own documentation checks; a missing link, a missing npm script and a dist command with no source are each reported (and a real command is not); a hand-edited capability page is caught and regeneration fixes it; a capability pointing at a missing file, or claiming 'partial' with no limitation and no test list, is caught; a verified ledger entry with no commit and no tests reports both gaps; the registry has no 'implemented' capability without a test and no unfinished one without a stated limitation.
- Workflow checker and deployment checker still pass; docs:check runs in the CI validate job.

- The docs now make checkable claims: 417 passed, 7 documentation agreements hold, and a missing script or link fails the build.
- Fixed three real drifts the checker found: a documented `lint` script that never existed, 33 verified packages with no commit, and unvalidated evidence paths.

## Known gaps (tracked, not silently fixed)

- 37 of 48 work packages are still `pending`; 6 are `in_progress`. See the
  ledger for the exact claim per package.
- Deployment, live database migrations and provider live tests were **not**
  executed in this environment.

## 2026-12-09 — W15 credentials, keychain lifecycle and export

- model-select now seals keys with AES-256-GCM and a random per-value salt; the
  legacy static-salt ciphertext still decrypts and is rewritten on the next save.
- Keychain calls return typed results (unavailable / error) instead of swallowing
  failures. A keychain save records a nonsecret inventory entry, and clearing or
  deleting a profile also enumerates keychain accounts, so a keychain-only
  credential is actually removed.
- Silent downgrade is gone: with no keychain, a key is stored in the config file
  only when `MODEL_SELECT_ALLOW_FILE_STORAGE=1`; otherwise the save fails and
  says why.
- Export validates and quotes dotenv values, merges unrelated lines, writes
  atomically with mode 0600 and refuses newline injection.
- `validateApiKey` reports verified/rejected/rate_limited/unverified/not_required;
  an unknown provider is rejected and a 429 or network failure is never "valid".
- Verified: `npx tsc --noEmit` 0, `npm test` 31 passed in 4 files.

## 2026-12-09 — W16 provider resolution

- New `src/providers/resolve.ts` returns resolved/unsupported/misconfigured/
  ambiguous with the detect()-enriched entry. `fetchEntryResult()` keeps the
  reason when nothing was fetched, so "zero jobs" is distinguishable from
  "no provider" and "ambiguous".
- Aggregate feeds are no longer selected from a company display name (RemoteOK,
  IBM); explicit selection still works.
- Verified: 210 passed, 0 failed, 5 skipped.

## 2026-12-09 — W17 Greenhouse, Ashby, Lever, SmartRecruiters

- `Job` now carries sourceJobId, applyUrl, descriptionFormat, remoteMode,
  locations, updatedAt and structured compensation; `providerJobToRawListing()`
  is the single mapping into the pipeline record.
- Greenhouse keeps content, location.name and separates posted from updated time.
- Ashby uses jobUrl/applyUrl/publishedAt, honours isListed, keeps secondary
  locations and reads currency without inventing USD.
- Lever keeps descriptions (plain, HTML or list sections), apply URL and EU hosts.
- SmartRecruiters paginates with real parameters, hydrates bounded detail refs and
  never uses the API `ref` as the applicant link.
- Verified: 215 passed, 0 failed, 5 skipped.

## 2026-12-09 — W18 remaining adapters

- Workable: blank cells preserved, real link only, no fabricated slug, source id
  and posted date parsed.
- Workday: page-two failure keeps page one; bounded detail hydration fills the
  description.
- Recruitee, IBM, SolidJobs, Glints, RemoteOK, Remotive and Working Nomads keep
  the description/source id/apply URL they actually received.
- Jobstreet and Arbeitsagentur keep a real source id; a teaser is not promoted to
  a description.
- Verified: 223 passed, 0 failed, 5 skipped.

## 2026-12-09 — W19 direct SERP discovery (in progress)

- SERP hits are leads: generic hubs, blogs, company and search pages are dropped,
  and a kept lead has an empty company and an empty description, so it cannot
  count as a usable job. The source reports `partial` with that reason.
- Still open: JSON-LD @graph/MonetaryAmount parsing, SERP candidate hydration and
  the paid-request admission shared with W29.

## 2026-12-09 — W21 eligibility (in progress)

- New `src/utils/matching.ts`: word-boundary keyword matching ("intern" no longer
  matches "International"), workplace mode parsed separately from geography, and
  location restriction phrases.
- Location filter applies block rules before `always_allow`, so
  "Remote - United States only" fails a US block; unknown location/description
  pass with an explicit reason kept on the verdict.
- Verified: 230 passed, 0 failed, 5 skipped.
- Still open: candidate policy from validated user configuration and the same
  rules inside the reverse ATS scanner (W35).

## 2026-12-09 — W19 verified: JSON-LD, SERP hydration, paid admission

- `src/sources/jsonLd.ts` is the one JSON-LD reader: arrays, `@graph` and nested
  graphs, MonetaryAmount ranges in their own currency annualised by `unitText`,
  every `jobLocation`, `employmentType`, and a boolean `directApply` that is
  never used as a URL.
- `src/sources/serpHydration.ts` hydrates up to 10 candidates per query with
  concurrency 3 through the guarded transport. A page without JobPosting data
  stays unhydrated and its reason is reported.
- Serper drops generic hubs/blogs/company pages, keeps no invented company or
  description, hydrates what it keeps, and reports completed/partial/empty.
- `src/utils/paidAdmission.ts` reserves each paid request in a dated per-source
  ledger before sending it. Invalid budgets, a corrupt ledger and a spent cap all
  deny the request; the ledger write is atomic and an in-process queue serialises
  reservations. Serper and JSearch send zero HTTP when a request is denied.
- Verified: 241 passed / 0 failed / 5 skipped; the final run after W21 is 246.

## 2026-12-09 — W21 verified: eligibility and candidate policy

- `src/utils/matching.ts` gives word-boundary matching (intern vs International),
  a separate workplace mode and location restriction phrases.
- Block rules now beat `always_allow: Remote`, so Remote-US-only fails for an
  India-eligible candidate; unknown location/description pass with a reason.
- `src/utils/candidatePolicy.ts` reads the salary target, role priorities and
  availability dates only from `config/profile.yml`. The example profile is not a
  fallback, invalid values are dropped with a warning, an impossible calendar
  date is refused, and an unknown or other-currency salary is not a verdict.
- The reverse ATS scan uses the shared pipeline plus the salary target and prints
  rejection reasons, policy source and the skip counts.
- Verified: 246 passed / 0 failed / 5 skipped.

## Next

W20 (browser extractor completeness), then W22 (ranking corpus), W23-W35,
W37, W38, W40-W48. W36, W39 and W43 still have recorded gaps.

## W20 — Honest browser extraction outcomes

**Status:** verified (code and fixtures). **Live selectors:** unverified, because
no authorized canary was run.

Before W20 a hub that hit a CAPTCHA logged a warning and returned nothing, and a
detail page whose selectors had moved returned `null`. Both looked the same as a
search with no results.

Now every browser extractor returns a page outcome:

- `completed` — real records read (JSON-LD first, then selectors).
- `completed_empty` — a real result page with zero results, or a closed posting.
- `partial` — some items read, some skipped, with the reason.
- `blocked` — CAPTCHA, challenge, access denial or login wall.
- `drift` — the expected structure is gone.
- `navigation` — the page did not load as expected.

Block detection runs before empty detection. A block page therefore cannot be
reported or stored as a vacancy with no records. The router stores a record only
for a `completed` detail outcome and falls back to model extraction only for
`drift` and `partial`.

Hub pages now keep only real posting URLs: Indeed `/viewjob?jk=` or
`/rc/clk?jk=`, LinkedIn `/jobs/view/<id>`, Wellfound `/jobs/<id>-<slug>`. A card
without a usable link is counted as skipped and listed in the outcome reason.

`src/utils/pageOutcomes.ts` keeps per-run and per-source counts plus a bounded
trail, so a run report can say "indeed: 3 blocked, 1 drift, 12 completed"
instead of a bare zero. Reading them into the run summary belongs to W40.

**Checked:** `npx tsc --noEmit` exit 0; `npm run build` exit 0;
`node tests/run.mjs` → 258 passed, 0 failed, 5 skipped across 36 suites (the 5
skips need PostgreSQL). The new `tests/extractors.spec.js` suite runs 12 tests on
fake Playwright pages.

**Not checked:** no live board was contacted, so the current selectors are not
confirmed. No PostgreSQL, so the ingest side of the pipeline still skips.

## W47 — A handoff a reviewer can check

**Status:** verified (code, tests, docs). **Not yet exercised:** no package has
been sent to an external reviewer.

`npm run handoff` packages the changed files only: an allow-list of
`src/`, `tests/`, `scripts/`, `docs/`, `config/`, `deploy/` and `migrations/`
plus a few root files. `.env*` at any depth, `storage/`, `reports/`, `logs/`,
`data/`, `dist/`, `artifacts/`, `node_modules/` and `.git/` cannot enter.
`MANIFEST.json` records each file's SHA-256 and the head commit; `REVIEW.md`
opens with what the package does not prove and names the pending work packages.
A credential in an included file stops the build with exit 2 and writes no
package. `npm run handoff:check <folder>` re-hashes a package and fails on a
changed, missing or added file.

Four defects found in review and fixed here: the secret scan refused the handoff
suite's own fake credential URL (the literal is now built at run time); `--check`
with no folder built a package instead of exiting 2; a rebuild into the same
folder failed its own check because stale files stayed; and a refused build left
copied files behind with no manifest (files are now staged and swapped in only on
success). A nested env file such as `src/.env.local` also no longer passes the
allow-list.

The W46 ledger entry had no commit, which failed `docs:check`; it now records
`ddcb821`.

Second review: `checkPackage` joined the untrusted `MANIFEST.json` path onto
`files/` and read the result, so an edited manifest could make the receiver's
machine read and hash a file outside the package. A manifest path now must
resolve inside `files/`; `..`, absolute paths, drive letters, a NUL byte, a
symlink, a non-hex hash, invalid JSON and a missing `files` list all fail the
check with a named problem instead of a read. A test covers each case, and a
hand-run probe with `../../outside-probe.txt` exits 1 with "listed with a path
outside the package".

**Checked:** `npx tsc --noEmit` exit 0; `node tests/run.mjs` → 418 passed,
0 failed, 5 skipped; `npm run docs:check` → OK, 7 agreements across 8 guides and
14 capabilities. The CLI was run by hand: a package builds, passes its own
check, rebuilds into the same folder and still passes, and `--check` with no
folder exits 2.

**Not checked:** no reviewer has received a package. The secret scan uses fixed
patterns, so a credential that matches none of them would pass.

## W48 — Release gates, ledger reconciliation and delivery

**Status:** verified (code, tests, docs, local gates). **Not deployed**, and not
integration-verified against a database, a live board or a real host.

Every audited finding ID was compared with the ledger: all 73 IDs are covered by
at least one verified work package, so no new implementation was added here. The
package's work is the gate run, the crash drill it exposed and the report.

The drill found one defect. `replayFailures()` read the queue, replayed only the
lines it could parse, and rewrote the file with the entries that failed. A line
that could not be parsed was warned about and then deleted by that rewrite, which
contradicts the read path's promise to leave it in place. Replay now reads the
file itself and writes every unparsable line back unchanged.

`tests/crashRecovery.spec.js` runs two drills on disposable data. The first
SIGKILLs a child process after 201 of 500 dead-letter writes: every complete
record survives, the last line ends in a newline, and a second process replays
all of them and clears the file. The second appends a truncated line and proves
it survives a successful replay, is never replayed as a record, and stays in the
queue.

**Checked:** `npx tsc --noEmit` exit 0; `npm run build` exit 0;
`node tests/run.mjs` → 420 passed, 0 failed, 5 skipped across 63 suites;
`npm run docs:check` → OK, 7 agreements across 8 guides and 14 capabilities;
`npm run ci:check` exit 0; `npm run deploy:check` → 7 agreements;
`npm run perf:measure` → 5 ok, 0 warn, 0 breach; `npm ci --dry-run` exit 0 in
both trees; `model-select` build and 31 tests pass; a handoff package builds and
verifies.

**Database drill (after the first report):** a disposable `postgres:16-alpine`
container on `127.0.0.1:55432` applied all 4 migrations, reported the schema up
to date on a second `--check`, and turned the 5 skipped ingest tests green:
constraint under 20 concurrent duplicates, a failed write not called a
duplicate, the single-writer guard, a second process refused, and an insert that
survives a failure between commit and acknowledgment. `npm test` then reported
425 passed, 0 failed, 0 skipped. The container was removed afterwards.

**Not checked:** no backup/restore drill and no legacy-database drill.
No live canary ran, so browser selectors are unverified. CI never ran on a
GitHub runner. No reviewer received a package. Nothing was deployed. A current
`npm audit` did not complete, so the advisory counts are those recorded on
2026-12-08.
