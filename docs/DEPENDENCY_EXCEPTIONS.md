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

## Retained findings

### 1. `crawlee` 3.18.3 and its `@crawlee/*` internals — moderate

- **Advisory range:** `3.5.3-beta.0` – `3.18.2-beta.6` (and `@crawlee/core`
  `<=3.18.2-beta.6`); the only offered fix is `crawlee@4.0.0`, a semver-major
  rewrite of the crawling engine.
- **Reachable usage:** `crawlee` runs the crawl loop, request queue and dataset
  storage locally. The advisories concern request handling and `stream-json`
  parsing. Inputs are public job-board pages, not attacker-supplied streams.
- **Mitigation:** the crawler runs unprivileged, in a container with CPU/memory
  limits, and no crawlee-parsed payload is executed. Extraction output is treated
  as data.
- **Owner:** repository owner.
- **Expiry:** 2027-03-31, or when the `crawlee@4` migration (W17/W23) lands.
- **Exit plan:** migrate adapters to crawlee 4 behind the existing provider
  interface, run the deterministic suite plus live provider suite, then remove
  this entry.

### 2. `minimatch` (transitive via crawlee) — moderate

Covered by the crawlee entry: the advisory is reachable only through crawlee's
glob handling of local paths. No user-controlled glob pattern is passed to it.

### 3. `esbuild` 0.27.x — low (root and model-select, dev-only)

- **Advisory:** arbitrary file read when the esbuild **development server** runs
  on Windows.
- **Reachable usage:** esbuild is a build-time dependency of `tsup`, used to
  bundle `model-select`. No esbuild dev server is started by any script.
- **Mitigation:** build-only usage; no network-facing dev server.
- **Owner:** repository owner. **Expiry:** 2027-03-31.

## Update process

1. Run `npm audit --json` in the root and in `model-select/`.
2. Apply `npm audit fix` (never `--force`) and re-run both test suites.
3. Any remaining finding must be added here with path, reachability, mitigation,
   owner and expiry.
4. Exceptions expire: at expiry, either remediate or re-justify with a new date.
