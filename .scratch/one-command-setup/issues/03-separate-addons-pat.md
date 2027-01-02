# 03: Separate read-only PAT for private add-ons

**Status:** resolved
**Model:** Sonnet

## What to build

Private skills and plugins are downloaded with their own read-only token, `DEV_SETUP_ADDONS_GITHUB_PAT` by default, overridable with `addonsPatEnvVar` in `addons.json`. The repository token reaches only the Egress Proxy.

The private entries in the catalog are marked as private, so projects that adopt them get the token wired in.

## Acceptance criteria

- [x] With private add-ons, Compose `secrets.git_pat.environment` names the add-ons variable; the Egress Proxy never receives it, and the image build never receives the repository PAT.
- [x] Without private add-ons, no `git_pat` secret is written and the add-ons token is not asked for.
- [x] With private add-ons and no add-ons token, `H up` stops before building, names the variable and how to set it, and does not fall back to the repository PAT.
- [x] The presence check works for host variables and for a Secret Provider, and never prints a value.
- [x] `H status` reports by name whether the add-ons token is set when private add-ons exist.
- [x] All 14 `ValeriD/skills` entries in `engineering-workflow.json` have `"private": true`, and `H presets --name engineering-workflow` returns `ok: true`.
- [x] `H inspect` proposes `private: true` when a GitHub source is readable only with credentials. When it cannot tell, it says so.
- [x] Onboarding, add-on and secret-provider docs explain both tokens and the minimum scope of each.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, section 5.

- **Modules:** `kit-loader.mjs`/`assembler.mjs` (plan), `compose-render.mjs` (`git_pat`), `status.mjs`, `project.mjs` (pre-start check), `inspect.mjs`, `catalog/presets/engineering-workflow.json`.
- **Implementation anchors:** `PAT_ENV` in `manifests.mjs`; `hasPrivateAddons`; the `env-presence` helper that runs under `provider.wrap`.
- **Reuse:** The existing `env-presence` helper and Secret Provider wrapping (ADR-0010).
- **Dependency direction:** As in ADR-0006 and ADR-0010: values stay in the host environment and the target service.
- **Must not introduce:** A fallback between tokens, token creation, or reading a token value.
- **Validation seam:** Rendered Compose file, `H up`, `H status` and `H inspect` JSON.
- **Coverage:** Tier 1: `assembler.test.mjs`, `status.test.mjs`, `inspect.test.mjs`, `helper.test.mjs`. Implements modular-sandbox 12 (option A) and assemble-followups 02.

## Blocked by

- 02: `H up` regenerates, `H validate` detects drift

## Comments

Built in 7ce735e, 6282539 and 03a824f. Reviewed. Every `up` of a project with private add-ons asks for the token, including a plain start, because `H` cannot know whether the devcontainer CLI will build. `inspect` first reads a repository without credentials and uses the host's only when that fails. Open: `status` cannot read Pinned Ref ages of private add-ons.
