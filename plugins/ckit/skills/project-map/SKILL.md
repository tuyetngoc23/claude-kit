---
name: project-map
description: Live snapshot of the current repository (branch, runtimes, key package versions, version drift and peer conflicts, source tree, workspace packages) plus the project's own reference notes when they exist. Use before creating files or features, adding or upgrading dependencies, choosing a library or pattern, or when versions look inconsistent.
allowed-tools: Bash(ckit map *)
---

# Project map

## Live snapshot

!`ckit map`

Invoke this skill once per session; for a fresh snapshot later, or if the line above shows the command instead of its output, run `ckit map`.

## Reference notes

The snapshot ends with a `references:` line.

- When it lists files, read them before exploring the repository: `overview.md` (architecture, where new code goes), `catalogue.md` (reusable pieces, dead code not to copy), `known-issues.md` (version conflicts, tooling problems, workarounds). They are the project's own notes and take precedence over your assumptions.
- When it says `none`, offer the user `ckit map init` once. It creates editable notes outside the repository (`~/.config/claude-kit/projects/<hash>/map/` for this checkout; with `--shared` in `~/.config/claude-kit/repos/<repo-hash>/map/`, which every clone and worktree of the repository reads), or inside it with `--into-project` (kept out of git through `.git/info/exclude` unless `--track` is given). Never create, commit or publish them without the user's answer; fill `overview.md` from what you learn during the task only when the user asks.

## Version policy

- Never add, upgrade, downgrade or remove packages, or touch the lockfile, without the user's approval. Don't fix version conflicts (`declared vs installed`, `peer conflicts`) as a side effect of another task; report them. A package needed for one run only goes through `/ckit:install-guard`, which leaves `package.json` and the lockfile as they were.
- Write code for the installed versions the snapshot shows, avoiding APIs deprecated in that major.
- A monorepo is listed package by package (`packages:` line); place new code in the package that owns the feature.
