# Performance budgets

Budgets in this project are derived from measurements. There is no hand-written
target that nobody checked.

## What is measured

`node scripts/measure-performance.mjs` runs the shipped code against generated
input, with no network and no database, and times real stages:

| Stage | What runs |
| --- | --- |
| `identity` | `buildIdentity()` for each job (canonical URL, title and company normalisation, key derivation) |
| `dedupMark` | `markJobAsSeen()`; the following store flush is not timed |
| `dedupLookup` | `checkDuplicate()` against a store of 300 identities |
| `reportValidation` | `validateReportMarkdown()` over a 200-line report |

The same run records the counters a crawl records (requests, successes,
failures, jobs extracted and deduplicated) and reports the success rate and
dedup ratio those counters imply.

These are wall-clock timings for **this machine**. They say nothing about
throughput against live portals, which needs real pages and providers. The
baseline records that limitation in its `environment.note` rather than implying
a capacity figure.

## How a budget is derived

For every metric, `deriveBudgets()` takes the observed samples and sets:

- `warn` = the median of the samples;
- `breach` = the worst sample plus 25% headroom (below the worst for
  higher-is-better metrics, above it for lower-is-better ones).

Timings keep an absolute minimum margin of 0.05 ms, because a relative margin on
a 0.002 ms measurement rounds to zero and a budget of zero would call every run
a breach. Percentages keep the relative margin, so a 90% success rate breaches
below 67.5%, not at 89%.

With no samples the budget is `null` and the verdict is `unknown` with the
reason attached. Nothing is ever graded against an invented target.

## Files

- `docs/performance-baseline.json` — the committed baseline: provenance,
  environment, budgets and how to refresh them. Written atomically.
- `docs/performance-history.jsonl` — one line per recorded measurement, written
  only by `--update`. It is not committed by default.
- `testdata/benchmark/*.json` — **simulated** profiles used by
  `scripts/benchmark-runner.mjs`. Their artifacts are stamped
  `provenance: "simulated"` and their comparison with the measured baseline is
  labelled indicative only. A simulated run is never evidence of throughput.

## Refreshing the baseline

```bash
npm run build
npm run perf:update    # measure, derive budgets, rewrite the baseline
npm run perf:measure   # measure and compare without changing the baseline
```

A measurement is compared with the previously saved measured baseline only if
the platform, Node version, reported CPU count, generated-input recipe and
iteration count match. This rejects clearly different runs but does not prove
hardware equivalence. Missing or incompatible references (including older ones
without workload metadata) and unusable individual budgets produce
`unknown` verdicts, not passes.

`--update` saves fresh thresholds for the *next* run. Its report still judges
this run against the prior reference. In `--json` output, `budgets` are those
used for the verdicts, `comparison` describes the reference, and
`nextBaselineBudgets` appears only when refreshing.

## In a crawl

Real stages time themselves through `recordStageDuration()` (`extract` in the
LLM extraction path, `dedup` and `persist` in the orchestrator). The metrics
snapshot carries `stageTimings` with count, p50, p95 and max per stage, so
`maintenance monitor` shows what the last crawl actually cost.
