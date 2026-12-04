---
name: cache
description: Show what Claude Code and other agents keep on this machine (config directories, binaries, plugin versions, logs, profiles left by headless Chrome runs, npx copies, Antigravity) and remove the leftovers that nothing uses any more. Use when the user asks how much disk space Claude Code, its plugins or another agent take, what is safe to delete, to clean caches or old plugin versions, or why the disk fills up. Use it instead of `rm` on such folders, because the command checks what is in use and the user is asked first.
argument-hint: 'status [--all] [--json] | clean [--only <group,…>] [--older <days>] [--list] | clean --plan <id>'
allowed-tools: Bash(ckit cache), Bash(ckit cache status *)
---

# Caches and leftovers

## This machine now

!`ckit cache status`

If the line above shows the command instead of its output, run `ckit cache`. If `ckit` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ckit" cache`.

## What the report shows

- **Claude Code**: every config directory ckit finds (its size, whether a session runs on it, conversations, plugins), then the binaries, the plugin versions, the MCP logs and the temp files of sessions.
- **Leftovers of agent runs**: the profiles that headless Chrome runs left behind when they were killed, and the copies `npx` keeps.
- **Other agents**: Antigravity (`agy`). ckit reports it and removes nothing there.
- **Package caches** (`--all`): npm, pnpm, yarn and bun, each with its own cleaner. They belong to every project, not to an agent, and ckit does not remove them.

`can go: N` on a line is what a clean would remove now. Everything else stays, and the dry run says why for each item.

## What counts as unused

| Group             | It can go when                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-versions` | no session, lock or process uses the binary, the `claude` command does not start it, it was not started for a day, and it is not the newest spare (one stays) |
| `claude-plugins`  | no list of installed plugins has named the folder for 14 days, no live session has it loaded, and every running Claude started after it was replaced          |
| `claude-logs`     | the MCP log file was not written for 30 days                                                                                                                  |
| `chrome-headless` | no browser holds the profile's lock, no process has a file open in it, and nothing inside was written for a day                                               |
| `npx`             | no process runs from the copy, no file in it was read for 30 days, and the user did not keep it through the install guard                                     |

Whatever was used in the last 24 hours never goes, and what ckit cannot judge counts as in use.

## Cleaning

1. Run `ckit cache clean`. It is a dry run: it removes nothing, lists what would go and why the rest stays, and ends with the id of that list. The list is good for 30 minutes and for one use.
2. Tell the user in a few lines what would go (groups and sizes), what stays and why, and that removing is for good.
3. Run `ckit cache clean --plan <id>` as a command of its own with the Bash tool. The session guard asks the user with the numbers of that list, and their answer is the decision. The command then judges every item again and skips what is in use by then.
4. Report the receipt: what was removed, what stayed and why, what failed.

## Rules

- Never add `--yes`. It is the user's own yes for a place that cannot ask, and the guard refuses it from Claude.
- When the command is refused (a permission mode in which nobody is asked, `auto` among them, or the user says no), stop. Give the user the line to run themselves, `! ckit cache clean --plan <id> --yes`, and do not remove the same folders another way.
- Do not delete these folders with `rm`, `find -delete` or a script, and do not edit Claude Code's own records (`installed_plugins.json`, `sessions/`, the version locks).
- Do not pass `--older` or `--only` to make more go unless the user asked for it.
- Conversations are not a cache. How long Claude Code keeps them is `cleanupPeriodDays` in its settings, and changing it is the user's decision.
- A config directory that no session has used for months is the user's to remove. Say what the report shows and leave it.
- For a package cache, name the tool's own cleaner from `ckit cache --all`. Run it only when the user asks.
- Removing an npx copy means that the next `npx <tool>` installs it again, and the install guard asks then.

## Commands

- `ckit cache` (`status`): the report. `--all` adds the shared package caches, `--json` gives the same as data. It changes nothing.
- `ckit cache clean [--only <group,…>] [--older <days>] [--list]`: the dry run. `--only` takes group names from the table above, `--older` one number of days for every group (never below 1, plugin versions never below 14), `--list` prints every item on a line of its own.
- `ckit cache clean --plan <id>`: removes the list of a dry run after the user agreed.

Settings, under `cache` in ckit's config: `unusedDays` per group, `keepVersions` (spare binaries that stay), `clean` (the groups a clean covers) and `configDirs` (config directories ckit does not find by itself).

## Where ckit only reports

- As root, in a container, in WSL and in a sandbox nothing is removed.
- On macOS, and on Linux without `/proc`, binaries and npx copies are reported and not removed. Headless Chrome profiles are looked for on Linux only.
- Where a record of Claude Code cannot be read, the whole group stays, and the report says why.
