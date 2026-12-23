# Playwright Kit

A browser for a Node project: `playwright-cli` in `dev`, and a browser server in a sidecar that shares `dev`'s network namespace. `localhost` is the same in both, so a page bound to `127.0.0.1` in `dev` opens as it is. The browser has no internet route, and nothing else on the Internal Network can connect to it.

## Using it

- **Agents and people:** `playwright-cli open http://127.0.0.1:5173/`. No endpoint arguments are needed (`PLAYWRIGHT_MCP_CONFIG` names the Kit's config).
- **`@playwright/test`:** tests that use the `page` or `browser` fixtures run unchanged (`PW_TEST_CONNECT_WS_ENDPOINT`), with Chromium, Firefox or WebKit.
- **A project's own `chromium.launch()` scripts** do not work: `dev` has no browser. Connect to the sidecar instead:

  ```js
  const browser = await chromium.connect(process.env.PW_TEST_CONNECT_WS_ENDPOINT);
  ```

## Ports

The sidecar takes ports on `dev`'s localhost, so a dev server cannot use them:

| Port | Used by |
|---|---|
| 3333 | The browser server (`playwright-cli`, and project tests when the versions match) |
| 3334 | The second server, present only when the project's Playwright major.minor differs from the Kit's |

## Versions

A Playwright client is refused (`428 … version mismatch`) unless its major.minor equals the server's.

- `playwright-cli` and its server are one pinned pair. A contract test checks `pnpm-lock.yaml` against the server version in `kit.json`, and Renovate proposes them together. To update the CLI, change `package.json`, the lockfile (`pnpm install --lockfile-only`), `ARG VERSION` and `kit.json` together.
- The project's version is read from `@playwright/test` in the root and pnpm workspace `package.json` files. Different versions are an error; `--param playwright.version=<x.y.z>` settles it. Without any, the Kit's pinned version is used.
- Another major.minor adds the `playwright-project` sidecar at that version, and points `PW_TEST_CONNECT_WS_ENDPOINT` at it. Building it downloads that version's browsers (a few GB).

## Lifecycle

The sidecar lives in `dev`'s network namespace. `up` and `H up --recreate` keep them together. Recreating only `dev` (`docker compose up --force-recreate --no-deps dev`) strands the sidecar: its healthcheck turns unhealthy, and `docker compose up -d` repairs it.

## Supply chain

`@playwright/cli` is held by `trustPolicy: no-downgrade` (ADR-0001) like every other package. A release published without the usual provenance, such as 0.1.19, does not install; pick another release of the same Playwright major.minor.

The packages of both servers install frozen from a lockfile. The browsers the second server downloads at build time (`playwright install`) are in no lockfile, and Playwright checks their length, not a checksum. The first server's browsers come with its digest-pinned base image.
