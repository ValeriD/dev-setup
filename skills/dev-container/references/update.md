# Update images and definitions

Move a Consuming Project to the newest verified images (Toolchain, Egress Proxy, MCP Gateway, Add-on Builder, Kit Images) and to the Base, Toolchain and Kit definitions of the dev-setups checkout. Nothing else ever changes a project's versions. Work through the steps in order; each ends on the condition in **bold**.

## 1. Preview

Kit versions and definitions come from the checkout, so it has to be current: run `git -C <repo from H check> fetch` and compare it with its upstream. If it is behind, ask the user to pull it, or to go on with what it has.

Run `H update <dir>` with a command timeout of 10 minutes, here and in step 3: it verifies the signature and provenance of every image, about 20 seconds each. It writes nothing.

An update also resolves the npm dependencies of every sidecar and stdio MCP server again. It is how to leave a lockfile whose definitions today's rules refuse: `up`, `assemble` and `validate` name this command for one.

- `ok: false`: show `problems`, or `error` with `failed` (`resolve`, `cosign`, `signature`, `provenance` or `labels`) and `detail`. Say that nothing was changed, and stop: a failed check is the result of the update. When a problem names a command to run first, such as `assemble` or `migrate`, offer that.
- `upToDate: true`: say so, show any `warnings`, and stop.

**Done when you hold a preview with an `id`.**

## 2. Show what changes

- **Images**: each `changes.images` item, by `version` where it has one, else by shortened digest. For the Toolchain also `toolchain.versions` and `toolchain.log` (one line per commit), or its `note`. A version that goes down means the checkout is behind: say so.
- **Egress and Secrets**: every domain and Secret name in `changes.egress` and `changes.secrets`, added and removed.
- **npm dependencies**: every `name@version` in `changes.packages`, added and removed.
- **Sidecars, Agent Add-ons and Kit params** from `changes`: what comes, goes, or changes from what to what.
- **`changes.definitions`**: the definitions that differ and in which fields. Name those the points above do not already explain.
- Every `warnings` line: a Kit that left the catalog and stays as locked, files edited by hand that the update overwrites, and parts that could not be compared. When the preview has no `changes.egress`, say that egress, Secrets, sidecars and add-ons are unknown, not unchanged.

Then ask once: "Apply this update?"

**Done when the user has answered.** On no, nothing was written; say so and stop.

## 3. Apply

Run `H update <dir> --apply <id>`. It verifies everything again and writes the lockfile and the generated files together, only if the result is the one previewed. On `ok: false` with a new `id`, something moved in between and nothing was written: go back to step 2 with the new preview.

**Done when it returned `applied: true` and `H validate <dir>` returns `ok: true`.**

## 4. Recreate and summarise

Tell the user which host variable each added Secret needs, as **Add a secret** in [egress-and-secrets.md](egress-and-secrets.md) says. Then ask once: "Recreate the dev container now to use the update? Recreating ends any agent sessions running inside." On yes, run `H up <dir> --recreate`. On no, say that the update applies at the next recreate (VS Code "Rebuild Container").

Print what changed, the `files` (uncommitted, for the user to review and commit) and whether the container was recreated.

**Done when the summary is printed.**
