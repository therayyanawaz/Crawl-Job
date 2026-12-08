# Baseline record — commit 98df23b4

Date: 2026-12-08  
Repository: Crawl-Job  
Branch at baseline: `main`  
Commit: `98df23b4daab2cc9c21b12aa7a2483c1f2dc7c0c` (`feat: initial commit - production-grade web crawling platform`)  
Worktree: clean (no local modifications, no untracked files)  

This record freezes the state the repair programme started from. It is evidence,
not a claim that the baseline was healthy.

## Runtimes

| Component | Version |
| --- | --- |
| OS | Windows 11 (win32 x64) |
| Node.js | 22.23.1 |
| npm | 10.9.8 |
| TypeScript | as locked in package-lock.json |

No `AGENTS.md`, `CLAUDE.md` or other repository-specific agent instructions exist.

## Baseline gates

| Gate | Command | Result |
| --- | --- | --- |
| Typecheck | `npx tsc --noEmit` | exit 0 |
| Build | `npm run build` | exit 0 |
| Deterministic tests | `node tests/run.mjs` | **64 passed / 45 failed / 1 skipped** |
| model-select build | `npm run build` in `model-select/` | not run at baseline (`node_modules` absent) |
| model-select tests | `npm test` in `model-select/` | not run at baseline (`node_modules` absent) |
| Production import | `node dist/utils/preflight.js` | did not exist |

## Root cause of the 45 baseline failures

Every failure came from `src/providers/index.ts` loading adapters with a bare
filesystem path. Node's dynamic `import()` treats `C:\...` as a URL scheme, so
the loader failed with:

```
TypeError [ERR_UNSUPPORTED_ESM_URL_SCHEME]: Only URLs with a scheme in:
file, data, and node are supported... Received protocol 'c:'
```

The suite was therefore only green on Linux; it had never passed on Windows.
The fix (`pathToFileURL(filePath).href`) is part of W02/W43 and is covered by
`tests/containment.spec.js`.

## Credential inventory (names only)

`SERPER_API_KEY`, `JSEARCH_API_KEY`, `JSEARCH_API_KEYS_ROTATION`, per-provider
`*_API_KEY` variables resolved by `model-select`, `LINKEDIN_COOKIE`,
`DATABASE_URL` / `PG*`, `S3_ACCESS_KEY` / `S3_SECRET_KEY`, `PROXY_URLS`, and the
alert webhook URLs.

At baseline, a real Serper credential was embedded in `src/sources/serperApi.ts`, in
`.env.example`, and in git history. It was removed without being printed; the
repository owner must rotate or revoke it (external action, tracked in
`docs/IMPROVEMENT_WORK_LOG.md`).

## Mutable data

`storage/` (Crawlee request queue and datasets), `archives/`, `log.txt`,
`tracker.db` (SQLite), the PostgreSQL `jobs` table, and `.batch-state.json`.
