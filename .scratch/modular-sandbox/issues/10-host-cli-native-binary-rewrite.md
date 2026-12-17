Status: needs-triage
Type: research
Blocked by: 09

# 10: Evaluate rewriting the host CLI (`dev-container`) as a native static binary

## Problem

Even after refactoring `skills/dev-container/scripts/` into clean modular JS files, the host control plane (`dev-container` CLI + `installer/` library) still requires Node 24, `pnpm`, and `node_modules` installed on the developer's host machine.

## Goal

Evaluate and (if warranted after Ticket 09 settles the Kit delivery model) rewrite the host CLI into a single zero-dependency native static binary (e.g., Go or Rust — to be decided after evaluating JSON Schema Draft-07, JSONC, TOML, and YAML library ergonomics), matching the zero-dependency approach used for `egress-proxy/`.

## Key Questions

1. Which language (Go vs Rust vs keeping Node in a containerized CLI) gives the best maintenance-to-UX ratio once Ticket 09 defines the Kit format?
2. Can the rewritten binary absorb both `skills/dev-container/scripts/` and `installer/` into one cohesive tool distributed via GitHub Releases / OCI?
3. How do we preserve the existing Tier 1 behavioral test suite across the migration?
