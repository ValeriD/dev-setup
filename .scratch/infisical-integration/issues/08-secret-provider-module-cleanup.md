Status: ready-for-agent
Type: task
Model: Sonnet
Blocked by: 06

# 08: Secret Provider code cleanup (no behaviour change)

Follow-up from the branch code review (Standards: Divergent Change, Duplicated Code, Mysterious Name).

## Scope

- **Divergent change:** move provider config I/O (the config path, reading `secrets.json`, `bindSecrets` atomic write), `providerFor` memoization, `originSlug`, `envPresence` and `shadowWarnings` out of `docker.mjs` into `secret-provider.mjs` (or a sibling only if `secret-provider.mjs` would mix pure and I/O code badly; if so, keep pure functions in `secret-provider.mjs` and justify the split in the commit body). `docker.mjs` keeps only container/devcontainer/cosign CLIs; `devcontainer()` keeps calling the provider.
- **Duplication:**
  - `resolveBinding` and `withBinding`: write the JSON parse + `validateConfig` and the case-insensitive slug key lookup once.
  - `project.mjs`: write the `if (r.blocked) return { doc: { ok: false, dir: project, ...r.blocked } }` early return once (a small helper), and use it at all four call sites.
  - The non-empty env check (`commands.mjs` and `docker.mjs`): define it once and export it.
- **Mysterious name:** rename the `env-presence` subcommand handler in `commands.mjs` (e.g. `envPresenceCommand`) so it no longer shares a name with the spawning `envPresence()`.

## Constraints

- No behaviour or output change. Existing tests must pass unchanged, except for import paths.
- The spawn guard in `helper.test.mjs` stays exactly as it is.
- Never read or print a secret value.

## Acceptance Criteria

- [ ] `docker.mjs` holds no provider config, git slug or presence code.
- [ ] Each duplicate above exists once.
- [ ] The handler is renamed.
- [ ] `node --test skills/dev-container/scripts/test/helper.test.mjs skills/dev-container/scripts/test/status.test.mjs skills/dev-container/scripts/test/assembler.test.mjs` passes.

## Testing

No new tests. Run the three files above only.
