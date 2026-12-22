# Egress domains and secrets

Allowing or disallowing a domain and adding or removing a secret all change a Consuming Project's Add-on Manifest, `.devcontainer/addons.json`: `egress`, the names in `secrets` or on an MCP entry, and `hostEnv`. `H assemble <dir>` generates everything else from it. Follow the section for what the user asked, then **Finish**. Each section ends on the condition in **bold**.

## Allow a domain

1. Reduce what the user gave to a plain lower-case hostname: drop the scheme, credentials, port, path and a leading `*.`. `https://API.Example.com:443/v1` becomes `api.example.com`. A domain also allows all its subdomains, so say so when the user asked for one host and you write its parent. The Egress Allowlist works by hostname: refuse IP addresses, `localhost` and single-label names, and explain why.
2. Run `H status <dir> --skip-image-check --domain <domain>` and read `egress.check`. It covers all three layers and the project's Kits; the Base and Toolchain layers are read from the image the project pins, never from this checkout.
   - `allowed: true`: say it is already allowed and write nothing. Name each `allowedBy` domain with its `layer` (Base, Toolchain, Consuming Project or `Kit <name>`) and `neededBy`, and say when it is a parent domain of the one asked for. If `note` is present, add that Base coverage couldn't be checked.
   - `allowed: false`: no layer allows it; go on.
   - `allowed: null`: the project does not allow it, and Base coverage couldn't be checked (show `note`: usually the pinned image is not local yet). Say so, then go on: an extra project domain is harmless.
3. Otherwise add the domain to the top-level `egress` array of `.devcontainer/addons.json` (create the array if needed): that list is what the project itself needs, and removing an add-on never drops it. If the user says the domain is for one extension, add it to that entry's own `egress` instead, so it leaves with the entry. Leave every other entry's `egress` alone.
4. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)).

**Done when `H validate <dir>` returns `ok: true` and its `egress` lists the domain (or the entry's `egress` does, when the user named an add-on).**

## Disallow a domain

Only the project's own domains, the top-level `egress` of `.devcontainer/addons.json`, can be disallowed. Reduce what the user gave to a plain lower-case hostname as in **Allow a domain**, step 1.

1. Run `H plan-disallow <dir> <domain>`. It is read-only, and reads the Base and Toolchain layers from the image the project pins.
   - `ok: true`: show the plan: `remove` takes the domain out of the top-level `egress`. Name each `subdomainsStayAllowed` domain with its `layer` and `neededBy`: it stays reachable on its own. If `coveredBy` is present, the line is redundant: say the domain stays reachable through each covering `domain` (`coveredNote`), so removing it changes nothing reachable. If `note` is present, say Base and Toolchain coverage couldn't be checked, so one of those layers may still allow the domain.
   - `ok: false` with `neededBy`: refuse, and write nothing. Name each needer with its `domain`, `layer` and `neededBy`, and say what would disallow it instead: a Base or Toolchain domain can't be removed from a project; a Kit's domain (`layer: "Kit <name>"`) goes when that Kit is removed ([kits.md](kits.md)); a domain on an entry goes when that entry is removed ([addons.md](addons.md)); a parent domain on an entry or in a layer (a different `domain`) keeps all its subdomains allowed, so disallowing it means disallowing that parent.
   - `ok: false` with `allowedBy`: the domain isn't in the top-level `egress`. Say who allows it, as above, and write nothing.
2. Ask once to apply the plan. On yes, delete the domain from the top-level `egress` array (drop the array if it is now empty). Leave every entry's `egress` alone.
3. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)): the domain leaves `egress-proxy.json`, unless a layer the plan could not check still lists it. Say so when it stays.

**Done when `H validate <dir>` returns `ok: true` and its `egress` no longer lists the domain, or the plan was refused or declined.**

## Add a secret

A secret (Secret) is a host environment variable the container receives by name. Only its **name** passes through you. Never ask for the value, never read it (no `printenv`, `echo $NAME`, shell profiles or `.env` files), never write it anywhere. If the user pastes a value anyway, do not repeat or store it; tell them it is now in this conversation and that they may want to rotate it.

1. The name must match `^[A-Z_][A-Z0-9_]*$`. If the user gave something else, propose the upper-case form and ask.
2. Decide who declares it in `.devcontainer/addons.json`. List the project's `mcp` and `mcp-remote` entries.
   - The user named an MCP server, or said the secret is for one: declare it on that entry, so it goes with the server when the server is removed.
     - `mcp`: add the name to the entry's `env` array (create it if needed).
     - `mcp-remote`: set `bearerTokenEnv` to the name. It holds one name: if it already names another, ask before replacing it.
     - The entry has a `preset` tag: say that the project's copy now differs from the Preset, and that a later resync would show the difference.
   - No MCP server needs it (the project has none, or the user says the variable is for something else, such as a CLI or a test run): add the name to the top-level `secrets` array (create it if needed). It is container-wide: every process in the container gets it, and removing an add-on never removes it. Never put it on a skill, plugin or hook entry; those have no secrets field.
   - The user did not say, and the project has MCP servers: ask whether one of them needs it, or the container as a whole.
   - The name is already declared there: leave that declaration as it is. It may be declared both on an MCP entry and at the top level.
3. The host variable has the same name as the secret unless the user says otherwise. For a differently named one, add `"NAME": "HOST_VARIABLE"` to the top-level `hostEnv` object of `addons.json` (create it if needed): names only, on both sides. The two GitHub PATs are the exception: their host variables are `patEnvVar` and `addonsPatEnvVar` ([The two GitHub tokens](addons.md#the-two-github-tokens)), and `H assemble` refuses a Secret that would read the add-ons one.
4. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)).

**Done when `H validate <dir>` returns `ok: true` and its `secrets` lists the name with a `hostEnv`, and its `neededBy` names the MCP entry or `container-wide`.** A `via` says that a compose service provides the secret: with `via: "egress-proxy"` the Egress Proxy holds the value and injects it into requests, and the container itself holds only a placeholder.

Then tell the user, with the `hostEnv` from `validate` filled in for `NAME` (it differs from the secret's name when `hostEnv` maps it) and the value left to them:

> Export `NAME` on the host before the container starts, e.g. in your shell profile: `export NAME=<your value>`. VS Code and `devcontainer up` read it from the environment they were started from. The value stays on your machine; only the reference is in the repository. While it is unset, the container start prints a warning naming it (and the MCP server that needs it, or "container-wide").

When the project is bound to a Secret Provider (`H status <dir> --skip-image-check` shows an `env.provider.name` other than `env`), tell the user instead to add `NAME` in the secret manager, in the project and environment bound, and to apply it with `H up <dir> --recreate`: see [secret-providers.md](secret-providers.md).

## Remove a secret

Only a container-wide secret, a name in the top-level `secrets` of `.devcontainer/addons.json`, is removed this way. A secret an MCP server declares goes when that server is removed ([addons.md](addons.md)). Only names pass through you, as in **Add a secret**.

1. Run `H plan-remove-secret <dir> <NAME>`. It is read-only.
   - `ok: false` with `neededBy`: an MCP entry still declares the name. Refuse, write nothing, name each entry, and say the secret goes when that entry is removed.
   - `ok: false` otherwise: the name isn't declared in the project manifest. Say so and write nothing.
   - `ok: true`: `remove` takes the name out of the top-level `secrets`. `stillDeclaredBy` names each Base or Toolchain layer or Kit that declares it too, through which the container still receives it; empty means it stops receiving it. `removeHostEnv: true`: its `hostEnv` mapping goes too. If `note` is present, say Base and Toolchain secrets couldn't be checked: if one of those layers declares the name, the container still receives it.
2. Show the plan and ask once to apply it. On yes, delete the name from the top-level `secrets` array (drop the array if it is now empty). On `removeHostEnv: true`, also delete the name from `hostEnv` (drop the object if it is now empty).
3. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)).

**Done when `H validate <dir>` returns `ok: true` and its `secrets` no longer lists the name (or lists it only for a declarer that remains), or the plan was refused or declined.**

Then, when the plan has `unsetOnHost`, tell the user they can unset that variable on the host (remove its `export` from their shell profile) if nothing else of theirs uses it. Never ask for, read or check its value.

## Finish

Egress and secrets take effect when the container is created. Ask once, after all the user's changes: "Recreate the dev container now to apply them? Recreating ends any agent sessions running inside." On yes, run `H up <dir> --recreate`. On no, say the changes apply at the next recreate (VS Code "Rebuild Container", or `H up <dir> --recreate` with a Secret Provider, whose values a VS Code rebuild does not get).

Print the changed files (uncommitted, for the user to review and commit), the domains allowed or disallowed, the secret names added with the server that needs each (or "container-wide") or removed, the host variables still to export or now free to unset, and whether the container was recreated.
