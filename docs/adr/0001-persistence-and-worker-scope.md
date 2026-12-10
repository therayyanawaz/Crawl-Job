# ADR 0001 — Persistence mode and worker scope

- Status: accepted
- Date: 2026-12-08
- Deciders: repository owner

## Context

The crawler writes to three different places with three different lifecycles:

1. **PostgreSQL** (`jobs` table) — the canonical, queryable job record used by the
   export, liveness, reconciliation and reporting commands.
2. **Crawlee storage** (`storage/`) — request queue, datasets, key-value store.
   Written by the crawler framework, one JSON file per record.
3. **Local files** — `tracker.db` (SQLite), `archives/`, `log.txt`, report and CV
   artifacts.

The audit found no written decision about which of these is allowed to be the
source of truth, and code that treated each of them as authoritative at different
times (for example deleting `jobs` rows from a heuristic liveness result while
leaving the Crawlee dataset intact).

## Decision

1. **PostgreSQL is the canonical record for jobs.** Any other representation is a
   cache, a staging area or an artifact. Destructive maintenance must go through
   the canonical table, never by deleting Crawlee dataset files directly.
2. **Crawlee storage is operational, not authoritative.** It may be rebuilt from
   the source APIs; it must never be the only place a job exists after ingestion.
3. **Expiry is a soft close.** Liveness sets `liveness_status`, `closed_at` and
   `closure_reason`. Rows are never physically deleted by a heuristic check. A
   later observation can reopen a record (`closed_at = NULL`).
4. **Worker scope is a single process.** The supported deployment is one crawler
   process (`node dist/main.js`) plus scheduled maintenance commands. There is no
   distributed lock, no multi-writer coordination and no claim of horizontal
   scalability. Concurrency inside the process is bounded by the configured
   `maxConcurrency`.
5. **Multi-process safety is out of scope until it is designed.** Any command
   that would be unsafe to run concurrently with the crawler (migrations,
   destructive cleanup) is documented as requiring the crawler to be stopped; it
   does not pretend to coordinate.
6. **Schema changes are forward-only and additive.** `src/db/migrate.ts` adds
   columns with `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`; it does not drop or
   rewrite data. Schema changes use the versioned migration runner in
   `src/db/migrations.ts` (`schema_migrations` table with checksums).

## Consequences

- A liveness false positive costs a review, not a job record.
- Operators can rebuild Crawlee storage without losing the canonical table.
- Horizontal scaling is explicitly unsupported until a coordination design and
  its tests exist.
- Read paths must tolerate `closed_at` being set; queries that mean "active"
  should filter on it.

## Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Crawlee storage as source of truth | Not queryable, not transactional, one file per record, no referential integrity |
| Hard delete on expired postings | Irreversible; a heuristic 404 or bot challenge is not proof of closure |
| Multi-worker with advisory locks | No design, no tests, and no current load requirement |
| SQLite only | Already used for the tracker; the jobs corpus needs concurrent read/query access and the PostgreSQL deployment is existing behaviour |
