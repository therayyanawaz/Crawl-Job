# Dependency advisory exceptions

Audited 2026-12-08 with `npm audit --json` in both trees, after applying
non-breaking updates (`npm audit fix`, `vitest` 2.1.9 → 5.1.2, `vite` 8).

| Tree | Before | After |
| --- | --- | --- |
| root | 29 (12 high, 16 moderate, 1 low) | 13 (0 high, 12 moderate, 1 low) |
| model-select | 12 (3 critical, 6 high, 3 moderate) | 1 (0 critical, 0 high, 1 low) |

Both locked installs were reinstalled with `npm ci` and re-tested afterwards
(root: 115 deterministic tests pass; model-select: 13 tests pass, `tsup` build
succeeds).

Re-audited 2026-12-10 after the major updates (Crawlee 4, js-yaml 5,
TypeScript 7): root `npm audit` reports **16 moderate, 0 high, 0 critical**;
model-select reports **0**. The remaining root findings are the `css-what`
chain below. `npm outdated` shows only `@types/node` 26.6.11 → 26.6.12 wanted
in both trees (types only, no runtime change).

## Retained findings

### 1. `css-what` 6.2.2 (transitive via cheerio, css-select and Crawlee) — moderate

- **Advisories:** GHSA-4x64-245j-54h4 (raw CSS delimiters re-emitted in
  selectors), GHSA-2xp8-p559-r942 and GHSA-9j36-46c5-8qff (stack exhaustion on
  deeply nested selectors). All three are moderate in `css-what` 6.2.2.
- **Chain:** everything else in the report (`crawlee`, `cheerio`,
  `css-select`, `cheerio-select`, and the `@crawlee/*` packages) is flagged
  only because it depends on the vulnerable `css-what`. Paths:
  `cheerio → cheerio-select → css-what@6.2.2` and
  `crawlee → @crawlee/* → css-select → css-what@6.2.2`.
- **Reachable usage:** selectors are hard-coded in this repository (extractors
  and hydration). No selector string comes from a portal page, a config file
  or a user. Page HTML is parsed as data; a hostile page can at most make the
  parser spend stack/time on its own job record.
- **Fix state:** `npm audit` offers no fix for 12 of the 16 entries
  (`fixAvailable: false`). There is nothing safe to apply today.
- **Mitigation:** the crawler runs unprivileged, in a container with
  CPU/memory limits, and no parsed payload is executed.
- **Owner:** repository owner.
- **Expiry:** 2027-03-31.
- **Exit plan:** when a fixed `css-what` (or a `crawlee`/`cheerio` release
  carrying it) is published, run `npm audit fix`, re-run both test suites,
  then remove this entry.

### 2. `esbuild` 0.27.x — low (root and model-select, dev-only)

- **Advisory:** arbitrary file read when the esbuild **development server** runs
  on Windows.
- **Reachable usage:** esbuild is a build-time dependency of `tsup`, used to
  bundle `model-select`. No esbuild dev server is started by any script.
- **Mitigation:** build-only usage; no network-facing dev server.
- **Owner:** repository owner. **Expiry:** 2027-03-31.

## Resolved since the previous audit

- **`crawlee` 3.x advisories** (the old entry 1): resolved by the Crawlee 4
  migration. The new Crawlee 4 chain is flagged only through `css-what`
  (entry 1 above).
- **`minimatch`**: no longer reported.

## Update process

1. Run `npm audit --json` in the root and in `model-select/`.
2. Apply `npm audit fix` (never `--force`) and re-run both test suites.
3. Any remaining finding must be added here with path, reachability, mitigation,
   owner and expiry.
4. Exceptions expire: at expiry, either remediate or re-justify with a new date.
