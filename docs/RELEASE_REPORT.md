# Release report — W48

This report states what was built, what was run, what it measured, what did not
run and what waits for an authorized person. It is the closing report of the
48-package improvement plan in `docs/IMPROVEMENT_STATUS.json`.

Date: 2026-12-10. Branch: `main`. Code commits: see the ledger entry W48.

## The three states, kept apart

| State | Meaning here |
| --- | --- |
| **Code complete** | Every work package W01–W48 has a committed change. |
| **Integration verified** | A gate ran on this machine against real code, a real filesystem or a disposable local store. Only the rows marked yes below. |
| **Deployed** | **No.** Nothing was deployed, installed on a host, published or migrated. |

No part of this work is deployed. No live job board, paid provider, database
server, cloud bucket, mail or messaging channel was contacted.

## Gates

| Gate | Result | Evidence |
| --- | --- | --- |
| A. Install and bootstrap | Partial | `npm ci --ignore-scripts --dry-run` exit 0 in the root and in `model-select/`; root `tsc` build exit 0; `model-select` `tsup` build exit 0; `npm run ci:check` exit 0. A real `npm ci` was not run in place, so a clean-checkout install is not proven. |
| B. Durable truth and identity | Yes (disposable server) | `tests/crashRecovery.spec.js` SIGKILLs a child process during dead-letter writes: all 201+ complete records survive, replay recovers all and clears the file. Against a disposable PostgreSQL 16 container on `127.0.0.1:55432`, `npm run db:migrate` applied all 4 migrations and `node tests/run.mjs` ran 425 tests with 0 failed and 0 skipped. See the drill section below. |
| C. Bounds, concurrency and lifecycle | Yes (local) | 420 tests pass, including bounded persistence concurrency, domain limits, transport caps and lifecycle timeouts. Shutdown steps run once, in order, and exit within the deadline. |
| D. Source and relevance quality | Partial | 16 adapters are covered by `tests/adapters.spec.js` and `tests/adapters2.spec.js` on fixtures; page outcomes distinguish empty, partial, blocked, drift and navigation. **Live selectors are unverified**; no canary ran. |
| E. Security, secrets and cost | Partial | Secret scan refuses the handoff package; SSRF, redirect and private-address rules tested; cost admission fails closed on a corrupt ledger; `docs/DEPENDENCY_EXCEPTIONS.md` records the remaining advisories with owners and 2027-03-31 expiry. A fresh `npm audit` could not be completed (registry access), so current advisory counts are unknown. |
| F. Workflow and human-facing evidence | Yes (tests) | Dry runs write no state; prepared documents never become submitted; due dates use event chronology; report artefacts are validated. No real application or message was sent. |
| G. Maintenance, restore and operations | Partial | Invalid retention fails closed; preview and execution share one plan; archives verify content identity before delete; health degrades on failed delivery. Migrations ran on a fresh disposable database and a re-run reported "Schema is up to date". **No backup/restore drill and no legacy-database drill ran.** |
| H. Quality, evidence and completion | Yes | Deterministic suite rejects empty, malformed and hanging suites; `npm run docs:check` exit 0; benchmarks measure real stages; this report and the ledger carry the evidence. CI ran locally only, never on a GitHub runner. |

## What changed in this package

- `src/utils/persistenceDeadLetter.ts`: `replayFailures()` now reads the queue
  file itself and writes back every line it cannot parse, together with the
  entries that still fail. Before, a malformed line was warned about and then
  deleted by the atomic rewrite.
- `tests/crashRecovery.spec.js`: a bounded crash and recovery drill. A child
  process writes dead-letter entries and is SIGKILLed; a second process verifies
  that no complete record was cut and that replay recovers all of them. The
  second test checks that a truncated line survives replay unchanged and is
  never replayed as a record.
- Ledger: W48 marked verified with its evidence. The `docs:check` ledger rule
  passes with all 48 packages verified.

## Before and after

| Measure | Baseline (`docs/baseline-98df23b4.md`) | Now |
| --- | --- | --- |
| Deterministic suites | 15 files | 63 files |
| Tests passed | 93 | 425 with a database, 420 without |
| Failed | 0 | 0 |
| Skipped | 0 | 0 with a database, 5 without |
| Typecheck / build | passed | passed (`npx tsc --noEmit` exit 0) |
| Documentation check | none | 7 agreements, 8 guides, 14 capabilities |
| Work packages verified | 0 | 48 |

Test count went from 258 during W20 to 420 now. The difference is added
coverage, not a change of runner.

## Provenance

| Item | Value |
| --- | --- |
| Node.js | v22.23.1 (minimum supported 22.15.0, `docs/RUNTIME.md`) |
| npm | 10.9.8 |
| OS | win32-x64 |
| TypeScript | 5.9.3, `module: Node16`, ESM |
| Branch | `main` |
| Lockfiles | root and `model-select/` both install from their own lockfile |

## Measured limits

From `npm run perf:measure` on this machine, 300 iterations, generated input,
no network:

| Stage | p50 ms | p95 ms | max ms |
| --- | --- | --- | --- |
| identity | 0.001 | 0.003 | 0.153 |
| dedupMark | 0.005 | 0.008 | 2.21 |
| dedupLookup | 0.001 | 0.001 | 0.106 |
| reportValidation | 0.129 | 0.232 | 2.3 |

All five budgets were within their measured range (5 ok, 0 warn, 0 breach).
Success rate was 90%. These are wall-clock timings for local code. They say
nothing about crawl throughput against live portals, and `docs/PERFORMANCE.md`
labels them that way.

## Database drill

Run on 2026-12-10 against a disposable `postgres:16-alpine` container. The
container listened only on `127.0.0.1:55432`, used a throwaway password and was
removed after the run. The data was disposable and is gone.

| Step | Result |
| --- | --- |
| `npm run db:migrate` | exit 0; applied `0001_jobs_baseline`, `0002_indexes`, `0003_observation_contract`, `0004_liveness_schedule` |
| `npm run db:migrate -- --check` | exit 0; "Schema is up to date." |
| `npm test` with the scratch `PG*` variables | exit 0; 425 passed, 0 failed, 0 skipped across 63 suites |

The 5 tests that used to skip and now pass are the database-backed ones in
`tests/ingest.spec.js`:

1. twenty concurrent identical submissions yield one canonical row
2. a failed write is not reported as a duplicate
3. single-writer guard refuses a live second writer and reopens after release
4. a separate process is refused while the writer lock is held
5. insert survives a failure between commit and acknowledgment

The other 2 tests in that suite never needed a database and already passed.

## Remaining risks

1. **No backup/restore drill and no legacy-database migration drill.** A fresh
   database migrates correctly and a re-run is a no-op, but a restore from a
   dump and a migration of an older populated database were not exercised.
   Owner: repository owner. Next step: take `pg_dump` of the scratch database,
   restore it into an empty one, and migrate a copy of an older schema.
2. **No live canary.** Selector and JSON-LD paths for every browser board are
   tested on fixtures only. A board redesign will show as `drift`, not as a
   silent zero, but the current selectors are not confirmed. Owner: repository
   owner. Next step: run the opt-in live suite with an authorized target.
3. **CI has not run on a GitHub runner.** `ci.yml` is checked for referenced
   scripts and files, but the workflow itself was never executed by GitHub.
4. **No external review.** The handoff builder is tested; no package has been
   sent to a reviewer, so the review path is untested.
5. **Deployment is manual and unexercised here.** Unit files and the deploy
   script pass `npm run deploy:check`; nothing was installed on a host.
6. **Dependency advisories are dated.** The exceptions file was written
   2026-12-08 and expires 2027-03-31. A current audit was not obtained.

## Migration and rollback

- Database: `npm run db:migrate` applies versioned, checksum-locked migrations.
  A changed applied migration is reported as drift and not applied. Rolling
  back a schema change needs a database backup taken before the migration;
  this project has no automatic down-migration.
- Runtime: Node 22.15.0 or newer. `deploy/deploy.sh` records a rollback marker
  for the previous release, and `docs/OPERATIONS.md` describes the rollback.
- Dead-letter queue: the file format did not change. Replay removes recovered
  entries and keeps the rest, including lines it cannot parse. A rollback to the
  previous code still reads the same file.
- Handoff packages: `MANIFEST.json` version 1 is unchanged. The check is
  stricter: a manifest path outside `files/` is refused.

## Externally blocked actions

| Action | Why it did not happen | Who and what next |
| --- | --- | --- |
| Backup/restore and legacy-database drill | Fresh migration and 425 tests ran on a disposable server; a dump/restore and a legacy schema were not tried | Owner: `pg_dump` the scratch database, restore it empty, and migrate a copy of an older schema |
| Live board canary | Needs an authorized target and network | Owner: run `npm run test:live` with approved credentials |
| Deployment | Needs a host and authorization | Owner: run `deploy/deploy.sh` on the target and check `npm run preflight` |
| External review | Needs a reviewer and a channel | Reviewer: accept the package from `npm run handoff` and report findings |

Deployment, credential rotation, live-source completeness, applications and
messages remain outside this report because none of them happened.
