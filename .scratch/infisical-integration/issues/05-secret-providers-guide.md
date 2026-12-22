Status: resolved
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

- [x] The guide exists and matches the shipped behavior of 01–03.
- [x] It contains no example values that look like real tokens.

## Testing

Documentation only; no tests. Check every command and key in the guide against the code shipped by 01–04.

## Comments

Written `docs/secret-providers.md` against the shipped code of 01-04 and linked it from the README Secrets bullet and ADR-0010 Consequences. Shipped behaviour differs from the design in that the guide documents `H bind-secrets` (design had the skill write the file), the compose-environment git identity with the `dev-setups.env-expressions` pending-recreate label, and the `env-presence` shadow warning. Infisical precedence is stated as unconfirmed. Not verified against real Infisical.
