---
status: accepted
extends: ADR-0009
---

# The Dev Container is generated from `addons.json` and a lockfile

`assemble` took the Toolchain, images, Kits and params as flags and saved none of them, resolved `:latest` and read this checkout's definitions on every run, and wrote over lines the skill had added by hand. Running it again could change a project's versions, egress and Secrets without anyone asking, so nobody could run it again.

`.devcontainer/addons.json` now holds every choice for a project, and every other file in `.devcontainer/` is generated from it and `.devcontainer/addons.lock.json`. The lockfile holds the image digests, **copies** of the Base, Toolchain and Kit definitions, a `pnpm-lock.yaml` for each npm package installed outside an image build of this repository (sidecar packages and stdio MCP servers), and a hash of the inputs. All of them are committed.

- **`H up` regenerates only when the inputs changed** (`addons.json`, the GitHub repository read from `.git/config`, detected Kit params). Otherwise it starts the files as they are: no registry or cosign call, no diff.
- **Images are resolved and verified in four cases only:** the first `assemble`; something the lockfile lacks, such as an added Kit, the MCP Gateway for the first stdio MCP server, or another Toolchain; `H update`; and `H migrate` for the MCP Gateway (an older image cannot read dependency locks) and any image the older project never pinned. `update` and `migrate` preview first and write only the previewed result.
- **Generated files are not customised by hand, and there is no override file.** Something a project needs, such as a database, is added as a Kit, so it gets the same hardening.
- **Two GitHub tokens.** The repository PAT reaches only the Egress Proxy. Private Agent Add-ons are fetched with a second, read-only PAT that reaches only the image build. There is no fallback from one to the other.

A lockfile written under older rules must not lock a project out. `up`, `assemble` and `validate` refuse a definition that today's rules refuse and name `H update`, which checks only the lockfile's version, structure and digest pins before replacing the definitions; what it writes passes every check.

## Considered Options

- **Lock image digests only:** rejected. A `git pull` of dev-setups could then change a project's egress, MCP versions or sidecars.
- **Regenerate on every `up`:** rejected. Each start would need the registry, and could differ from what was reviewed.
- **A `docker-compose.override.yml` hook:** rejected. An override can add a network, a mount or a capability that removes the boundary of ADR-0006.

## Consequences

- A change to `addons.json` is one reviewable diff, and a fresh clone opens in VS Code without `H`.
- A project gets newer images and definitions only through `H update`. A fix in this checkout does not reach it before that.
- A hand edit of a generated file is not blocked. `H validate` reports it and `H up` starts the edited file as it is and names it, so the declared restrictions may not be the running ones. The next regeneration, for any change of the inputs, overwrites the edit. One wrong hand edit is therefore both overwritten and reported, and whatever it did is lost.
- A newer dev-setups may render the same inputs differently. That shows as drift in `validate` until the project is regenerated.
- A project from before the lockfile starts unchanged and cannot be regenerated or updated until it is migrated.
- The lockfile is large and repeats definitions of this repository in every project.
- Users who have private add-ons create a second token.
