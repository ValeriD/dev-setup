# Add or remove an Agent Add-on

An Agent Add-on is added to a project only after the user has seen what it contains at the commit it will be pinned to. `H inspect` resolves that commit, fetches the content into a temp directory, reads it without running anything, and proposes the manifest entry. You write the entry; `inspect` changes nothing.

## The two GitHub tokens

A project can need two fine-grained GitHub tokens. Each reaches one place, and neither stands in for the other. The user creates them; only their host variable names pass through you.

| Token | Host variable (default) | Rename with, in `addons.json` | Reaches | Minimum scope |
|---|---|---|---|---|
| Repository PAT | `DEV_SETUP_GITHUB_PAT` | `patEnvVar` | the Egress Proxy, at runtime | only this project's repository; Contents read and write (read-only if the container never pushes) |
| Add-ons PAT | `DEV_SETUP_ADDONS_GITHUB_PAT` | `addonsPatEnvVar` | the image build | only the private add-on repositories; Contents read-only |

The add-ons PAT is needed when an entry of any layer has `"private": true`, and one can serve every project on the host. Without it `H up` stops before building and names the variable in `missingHostEnv`: pass on its `hint`. VS Code "Reopen in Container" skips that check, and the build then fails at the private fetch with the variable's name in its log.

## Add

1. Work out the source. If the user gave only a name ("the Playwright MCP"), find its repository, npm package or URL, say which one you found, and ask the user to confirm it before inspecting. Pass it to `H inspect <source> --project <dir>`:
   - a skill, plugin or hook script in a GitHub repository: `owner/repo`, plus `--path <dir-or-file>` inside it and `--ref <branch|tag|sha>` if the user named one (default: the default branch);
   - a plugin listed in a marketplace repository: `owner/repo --plugin <name>`;
   - a hook script: also `--event <Event>` and, if wanted, `--matcher <pattern>`. Ask for the event if the user did not say;
   - a stdio MCP server: `npm:<package>` or `npm:<package>@<range>`, `--name <name>` if the default is poor, and `--env NAME` for each secret it reads;
   - a remote MCP server: its `https://` URL, `--name <name>`, and `--bearer-token-env NAME` if it needs a token.

   Pass `--agents claude` or `--agents codex` only when the user restricts the Agents. Only names of environment variables go into these options, never values.
2. Read the result:
   - `error` with `candidates`: the path is not an add-on. Show the candidates and ask which one, then inspect again.
   - any other `error` (an unreachable repository or ref): report it and stop.
   - `refused: true`: show every line of `reasons` and stop. Nothing is written. Do not offer a workaround such as a floating ref, an unpinned copy, or a Codex plugin.
3. Show the review, all of it, in this order:
   - the source and the resolved commit (`resolved.sha`, and `resolved.ref` it came from), or the exact npm version and its age, or the remote URL;
   - `inventory`: hooks (event, matcher, command), MCP servers (command or URL, env names), scripts, `bin/` files, skills, `allowedTools`, and every `shellInjection` line (say that the container disables skill shell execution, so these do not run there);
   - egress: `egress.onEntry`, the domains already on the proposed entry (the content certainly reaches them, or the remote server's host), and `egress.detected` domains, labelled as a heuristic (hosts seen in the files). Mark those whose `allowedBy` is set as already allowed (by any layer: the Base and Toolchain layers are read from the project's pinned image); an add-on's domains still go on its entry, so they leave with it. When `project.layers.known` is `false`, say Base coverage couldn't be checked (`project.layers.reason`);
   - `access.visibility` (git sources): `private` means only the host's credentials could read it, and `entry` carries `"private": true`, so say it needs the add-ons PAT ([The two GitHub tokens](#the-two-github-tokens)). `unknown` means `inspect` could not tell (offline, rate limited): show `access.reason`, ask the user whether the repository is private, and on yes add `"private": true` to the entry;
   - `warnings`, and `project.alreadyDeclared` if the project already has this Add-on.
4. Ask once: add it, and which more domains it needs. The `onEntry` domains come with it; offer the `detected` ones without recommending them. For a stdio MCP server npm declares no domains, so ask which ones it reaches.
5. If the user declines, stop. Nothing has been written.
6. On yes, edit `.devcontainer/addons.json`:
   - append `entry` exactly as returned, untagged (no `preset` field);
   - add each agreed extra domain to that entry's own `egress` (create the array if needed). Never put an add-on's domain in the top-level `egress`: that list is what the project itself needs, and removing an add-on never touches it.
7. If the entry names secrets (`env`, `bearerTokenEnv`), the entry itself declares them. For each name, do step 3 of **Add a secret** in [egress-and-secrets.md](egress-and-secrets.md) (a differently named host variable), and tell the user what to export, as that section says. Never ask for a value.
8. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)). For a stdio MCP server this locks its npm dependencies; a problem saying they `could not be locked` carries pnpm's reason: show it, and offer another version or removing the entry.

**Done when `H validate <dir>` returns `ok: true`, or the user declined.**

## Remove

1. Read `.devcontainer/addons.json` and find the entry's index in `addons`. If several entries match what the user said, ask which.
2. Run `H plan-remove <dir> <index>`. It is read-only and says:
   - `remove`: the entry. With `presetNote`, the entry came from a Preset: say that the project will differ from that Preset, and offer removing the whole Preset instead ([presets.md](presets.md));
   - `dropsWithEntry`: the entry's own egress domains, which go with it. Each has `stillAllowedBy`: a staying entry's egress, the top-level `egress` (what the project itself needs), or `Base: …` / `Toolchain: …` / `Kit <name>: …` (a layer or Kit that also allows it) that keeps it allowed; empty means the domain stops being reachable;
   - `secretsWithEntry`: the Secrets the entry declares, which go with it. Each has `stillDeclaredBy` (a staying MCP entry, `container-wide` for the top-level `secrets`, or `Base: …`, `Toolchain: …` or `Kit <name>: …`); empty means the container stops receiving it. `removeHostEnv: true`: its `hostEnv` mapping goes too. `unsetOnHost`: the host variable nothing in the project needs any more.
   - `note`, when `layers.known` is false (the pinned image is not local; nothing is pulled): say the Base and Toolchain layers couldn't be checked, so one of them may still allow a dropped domain or declare a dropped secret, which the container then still receives. The plan is still valid.
3. Show the plan and ask once to apply it.
4. On yes, delete the entry. Its domains and secret names go with it; the top-level `egress` and `secrets` stay untouched. For each secret with `removeHostEnv: true`, delete its name from `hostEnv` (drop the object if it is now empty).
5. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)). Then tell the user they can unset each `unsetOnHost` on the host if nothing else of theirs uses it.

**Done when `H validate <dir>` returns `ok: true`, or the user declined.**

## Finish

The project layer is installed when the container is created. After all the user's changes, ask once: "Recreate the dev container now to apply them? Recreating ends any agent sessions running inside." On yes, run `H up <dir> --recreate`. On no, say the changes apply at the next `H up <dir> --recreate`. Print the changed files (uncommitted, for the user to review and commit), the entries added or removed with their Pinned Refs, the domains allowed or dropped, the host variables to export (the add-ons PAT included when an entry is private), and those now free to unset.
