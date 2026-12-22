# 05: Explicit updates and migration of existing projects

**Status:** ready-for-agent
**Model:** Opus

## What to build

Projects change versions only when the user asks, and projects set up before the lockfile can move over without losing anything.

- **Update:** a command resolves the newest images and definitions, verifies them and shows what would change. A second, explicit step applies it.
- **Migration:** a command reads an old project's generated files, shows the `addons.json` and lockfile it would write, and applies them only when asked.

## Acceptance criteria

- [ ] The update preview writes nothing and lists old and new image versions plus changes to egress, Secrets, sidecars and add-ons coming from Base, Toolchain and Kits.
- [ ] Applying writes the verified lockfile and regenerated files together. Any failed signature or provenance check leaves every file as it was.
- [ ] After applying, the `Dockerfile` builds from the new Toolchain image. `update.md` no longer refers to an `"image"` key in `devcontainer.json`.
- [ ] Migration of a fixture made by the assembler as it was before 01 recovers the Toolchain, image digests, Kits, params, repository, PAT variable and Secret host mappings (including a differently named host variable).
- [ ] Migration keeps the existing digests; it does not update images. Definitions come from the current checkout, and the preview shows any resulting difference.
- [ ] Anything migration cannot map, such as a hand-added service, mount or `remoteEnv` value, is listed by name and location. Values are never printed.
- [ ] The placeholder `owner/repo` is not carried over.
- [ ] `H up` on a project without a lockfile starts it unchanged and suggests the migration. It never performs it.
- [ ] `migrate.md` offers Presets, including those the old container used, and separates moving a foreign dev container from upgrading an older dev-setups project.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, sections 2, 3 and 6.

- **Modules:** `commands.mjs`, `assembler.mjs` and the lock module (apply), `registry.mjs` (verification), `project.mjs` (`up` hint), `references/{update,migrate}.md`.
- **Implementation anchors:** `verifyImage`, `verifySignedImage`, `imageChanges`; `resolveDevcontainerImage` and the compose readers in `manifests.mjs`. Build the old-project fixture from `main` at `257bdf6`.
- **Reuse:** Existing signature, provenance and label checks, and the renderer from 01.
- **Dependency direction:** Update and migration produce a manifest and lock, then call the same generation path as `assemble`.
- **Must not introduce:** Automatic updates, background checks, or a general Compose parser dependency.
- **Validation seam:** JSON results and the project files before and after.
- **Coverage:** Tier 1 with fake registry results: `helper.test.mjs`, `assembler.test.mjs`. Read the `writing-for-agents` skill before editing references.

## Blocked by

- 04: Presets bring their Kits, and Kits can be added alone
- 03: Separate read-only PAT for private add-ons
