# 01: Project manifest, lockfile and flagless `H assemble`

**Status:** resolved
**Model:** Sonnet

## What to build

After the first `H assemble <toolchain> <dir> --image <ref> [flags]`, everything that was chosen is saved in the project. From then on `H assemble <dir>` regenerates the same files with no flags, no network lookups by `H`, and no lost settings.

Saved in `.devcontainer/addons.json` (the user's choices):

```json
{
  "toolchain": "node",
  "kits": [{ "name": "playwright", "preset": "frontend-development", "params": { "version": "1.63.0" } }, { "name": "cloudflare" }],
  "githubRepo": "owner/name",
  "patEnvVar": "MY_REPO_PAT",
  "hostEnv": { "API_TOKEN": "MY_HOST_API_TOKEN" }
}
```

- `kits[]` items may be a string (Preset files) or an object. The same Kit may appear once per `preset` tag plus once untagged; they collapse to one Kit when assembling. Conflicting `params` for one Kit are an error.
- `githubRepo`, `patEnvVar` and `hostEnv` are optional and written only when they differ from the default. `hostEnv` maps a Secret's name to a differently named host variable. It holds names, never values.
- The default Agent Kits stay as today when no Agent Kit is listed.

Saved in `.devcontainer/addons.lock.json` (what those choices resolved to): image digests, copies of the resolved Base, Toolchain and Kit definitions, and a hash of the inputs (`addons.json`, detected GitHub repository, detected Kit params).

`devcontainer.json` `remoteEnv` is generated from the declared Secrets and `hostEnv`.

The GitHub repository is read from the project's `.git/config`. The placeholder `owner/repo` route is gone.

## Acceptance criteria

- [x] A first `assemble` with Kits, params, a repository and a PAT variable, followed by `H assemble <dir>`, leaves every generated file byte-identical.
- [x] The second run makes no registry or cosign call (proved by an injected resolver that throws).
- [x] With a lockfile present, changing a Kit, Base or Toolchain definition or `core/images.json` in the checkout does not change the regenerated output.
- [x] Adding a Kit to `addons.json` resolves and verifies only what that Kit needs; every existing pin stays the same. A failed resolution writes nothing.
- [x] Secrets from the top-level `secrets`, MCP `env` and `bearerTokenEnv` all appear in the generated `remoteEnv` as `${localEnv:…}`, honouring `hostEnv`; re-running never removes them.
- [x] An HTTPS and an SSH GitHub `origin` each scope the route to that repository without a flag. `githubRepo` in the manifest wins. With neither, no GitHub route is written and the result says so and how to set one. `assemble` still never runs `git`.
- [x] `.git` being a file (worktree or submodule) is handled or reported clearly, never misread.
- [x] A project without a lockfile, called without flags, fails with a clear message and changes no file.
- [x] The schema rejects unknown fields and secret-looking values in the new fields; Preset files with string `kits` stay valid.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, sections 1 and 2.

- **Modules:** `assembler.mjs` (orchestration, all writes), `manifests.mjs` and `addons/addons.schema.json` (manifest shape), `compose-render.mjs` (`remoteEnv`), `kit-loader.mjs` (merge). A new lockfile module under `skills/dev-container/scripts/` may own reading, hashing and writing the lock.
- **Implementation anchors:** `assembleProject`, `mergeAssembly`, `renderDevcontainerJson`, `checkSecrets`, `secretsNeededBy`, `writeAtomic`; the `assemble` command in `commands.mjs`; `resolveImage` is the existing injection seam. `secret-provider.mjs` already parses an origin slug: reuse it if it fits.
- **Reuse:** Existing resolver, renderers and validators. No new dependency.
- **Dependency direction:** `commands.mjs` → `assembler.mjs` → lock/manifest/render modules. `core/` and `catalog/` never depend on the skill, except `core/addon-builder`.
- **Must not introduce:** A compose override hook, a second config format, or automatic re-resolution of existing pins. Do not change `H up`, `H validate` or the skill references (02).
- **Validation seam:** The JSON result of `H assemble` and the files in `.devcontainer/`.
- **Coverage:** Tier 1 only. Extend `assembler.test.mjs`, `helper.test.mjs` and `addons-validate.test.mjs`. Replaces assemble-followups 03 and the persistence part of 01.

## Blocked by

None (can start immediately)

## Comments

Built in e5deac9 and 4245e95. Reviewed; Tier 1 green (157 tests). When `assemble` is re-run with flags, an omitted flag keeps the saved choice. `--gateway-url` is stored in the lockfile.
