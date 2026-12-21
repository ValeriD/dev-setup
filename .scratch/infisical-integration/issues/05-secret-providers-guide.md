Status: ready-for-agent
Type: task
Model: Sonnet
Blocked by: 01, 03

# 05: Human setup guide `docs/secret-providers.md`

Design: [`../design.md`](../design.md) section 7.

## Goal

A person can set up Infisical once and onboard any project without exporting a variable by hand.

## Scope

`docs/secret-providers.md` covering:
- What a Secret Provider is, and the `env` default (nothing changes without config).
- Infisical Cloud vs self-hosted (`domain`), installing the CLI, and `infisical login`.
- The `dev-shared` project holding `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL` and future shared Secrets, imported through Secret Imports into each project's `dev` environment.
- Per-project Secrets: the names come from the Kits, and `H status` lists the missing ones.
- The `secrets.json` format and keys, written by `/dev-container` (`bind-secrets`) rather than by hand.
- Rotation or identity change: `H up --recreate`.
- Let `H up` create the container and attach VS Code afterwards. A container that VS Code creates gets empty values, which `egress-proxy` `/status` `missingSecrets` will show.
- Link it from the README's secrets section if there is one.

## Acceptance Criteria

- [ ] The guide exists and matches the shipped behavior of 01–03.
- [ ] It contains no example values that look like real tokens.

## Testing

Documentation only; no tests. Check every command and key in the guide against the code shipped by 01–04.
