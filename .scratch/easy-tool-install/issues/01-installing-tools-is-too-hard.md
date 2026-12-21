# Installing tools into a dev container is too hard

Status: needs-triage

## Problem

Adding a tool to a project's dev container takes several hand-wired pieces in different places, with no single declarative step. Adding Extensions (skills, plugins, hooks, MCP servers) has a manifest path; adding a system tool or browser does not, so each project invents its own.

## Example: Chromium for Playwright (pomoplan)

Getting headless Chromium working needed all of these, discovered by trial and error:

1. A project-local Dev Container Feature (`.devcontainer/features/playwright-deps/`) with an `install.sh` listing Debian libraries from `ldd chrome-headless-shell`, plus fonts (Cyrillic) for screenshots.
2. `PLAYWRIGHT_BROWSERS_PATH` set to a workspace path in the feature's `containerEnv`, and `.cache/` added to `.gitignore`.
3. A separate manual step after install (`pnpm browser:install`) because the browser binary is not in the image.
4. Egress allowlist edits in `.devcontainer/extensions.json`: `cdn.playwright.dev`, `playwright.download.prss.microsoft.com`, and `storage.googleapis.com` (a Chrome-for-Testing redirect target nobody documents).
5. A container restart or recreate for the allowlist to apply. A blocked host surfaces as `getaddrinfo EAI_AGAIN`, which does not point at egress.
6. `--cap-drop=ALL` and memory/pid limits had to be checked against Chromium's needs.

Plugins and other tools show the same shape: the right domains, env vars, and system packages are separate edits with no check that they agree.

## Wanted

- A way to declare a tool once (for example a "Tool" or Preset entry such as `playwright-chromium`) that carries its system packages, env vars, egress domains, and post-install step together.
- A shipped Playwright/Chromium option so projects do not hand-write a Feature.
- Clear diagnostics when a download fails because of egress policy: name the blocked host and the allowlist file.
- Status output (`dev-container` skill status) showing a tool's pending steps, such as "browser not installed" or "recreate needed for allowlist".

## Acceptance criteria

- [ ] A project can enable Chromium for Playwright with one declaration and no hand-written Feature.
- [ ] The needed egress domains are added by the same declaration.
- [ ] A blocked download reports the host and how to allow it.
- [ ] Docs describe the single path for adding a system tool, alongside adding an Extension.

## Comments
