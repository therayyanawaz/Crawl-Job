# Supported runtime policy

| Item | Value |
| --- | --- |
| Minimum supported Node.js | **22.15.0** |
| Deployment / CI Node.js | **22.23.1** (`.nvmrc`, `Dockerfile`, systemd units) |
| TypeScript syntax target | ES2022, `module: Node16`, ESM (`"type": "module"`) |
| npm | 10.x (the version bundled with Node 22) |

## Why 22.15.0 is the floor

`node:sqlite` (`DatabaseSync`), used by the tracker, became available without a
runtime flag in Node 22.13.0; 22.15.0 is the declared floor because the
current dependencies (Crawlee 4, TypeScript 7) require it. Older 22.x
releases do not satisfy `engines`, which the commands do not override.

The floor is a support statement, not a tested matrix: the repair environment
executes 22.23.1 only. `tests/containment.spec.js` asserts that the running
runtime can open a real `node:sqlite` transaction, and `npm run preflight`
refuses to declare an installation usable when the running Node does not satisfy
`engines`.

## Docker

Both build stages pin `node:22.23.1-slim`. The image installs production
dependencies only, runs as the unprivileged `node` user, exposes no port (the
process is not an HTTP server) and validates itself with `preflight` at build
time. The compose healthcheck runs the same preflight command.

## systemd

`deploy/crawl-job.service` runs `node dist/main.js` with
`/home/crawl-job/.nvm/versions/node/v22.23.1/bin` on `PATH` and uses
`node dist/utils/preflight.js` as `ExecStartPre`. It does not compile on the
server; deployment builds the artifact.
