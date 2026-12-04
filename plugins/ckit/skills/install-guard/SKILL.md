---
name: install-guard
description: Nothing gets installed without the user's consent. Use what is already on the machine; when a test, run or build is missing a package or tool, ask through `ckit installs add` with the reason, remove it with `ckit installs remove` when the run is over and report the receipt; propose keeping something only through `ckit installs keep`. Use before any command that installs, downloads or upgrades a package, tool, browser or runtime (npm/pnpm/yarn/bun install or add, npx or dlx of a tool that is not installed yet, pip, cargo, gem, go, brew, apt, playwright install, curl | sh), when a command fails because something is not installed, and before ending a task that installed something.
argument-hint: 'list | add [--project] <pkg…> --why "<reason>" | remove [<name>…] [--orphans] [--forget] | keep <name…> --why "<reason>"'
allowed-tools: Bash(ckit installs list *), Bash(ckit installs remove *)
---

# Install guard

`ckit installs $ARGUMENTS`

The machine and its disk are the user's. A package installed "just to run the tests" stays in `node_modules`, in a download cache or in the global packages long after the task, and nobody remembers why. So: use what is there, ask before adding anything, and take it away again.

## On the machine right now

!`ckit installs list`

If the line above shows the command instead of its output, run `ckit installs list`.

## Order of work

1. **Look first.** The project's own tools (`pnpm exec <bin>`, `npx --no-install <bin>`, `node_modules/.bin`), the tools on PATH (`command -v <tool>`), and the list above. Something that is there is used as it is, in the version that is there.
2. **Missing? Say so, then ask.** Tell the user what is missing and why nothing on the machine can do the job, then run one of the `add` commands below. The session guard turns it into a permission prompt that quotes your `--why`.
3. **Declined means stop.** Report what could not be run. Do not try another package manager, a manual download, a copy vendored into the repository or a different tool that needs installing too.
4. **Use it, then remove it.** When the run is over, `ckit installs remove`, and tell the user what the receipt says: what was removed, what was restored, what is still on disk.
5. **Keeping is the user's call.** If it will be needed often, `ckit installs keep <name> --why "<how often and for what>"` asks them. Never present a kept install as a fact.

The Stop hook holds the turn open once while something temporary is still installed; if you stop again without removing it, the user is told.

## Commands

| Command                                        | What it does                                                                                                                                                                                        | Left behind after `remove`                                                                                                             |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ckit installs add <pkg…> --why "…"`           | A command-line tool from the npm registry, installed into ckit's own tool folder (never the global packages) through a throwaway download cache. Its commands go on PATH                            | Nothing                                                                                                                                |
| `ckit installs add --project <pkg…> --why "…"` | A package the project itself must resolve (test environment, coverage provider, plugin). npm: `--no-save` with a throwaway cache, `package.json` and lockfile untouched                             | npm: nothing                                                                                                                           |
| the same in a pnpm project                     | pnpm has no `--no-save`: `package.json` and `pnpm-lock.yaml` are copied aside, edited by pnpm and put back byte for byte on removal; the copy pnpm keeps in `node_modules/.pnpm` is deleted with it | The downloaded files in pnpm's shared store, until `pnpm store prune` (which frees every unused package, so that is the user's to run) |
| `ckit installs remove [<name>…]`               | Removes this session's temporary installs and prints a receipt. `--orphans` adds what ended sessions left behind; a name also reaches kept installs (the user is asked)                             |                                                                                                                                        |
| `ckit installs keep <name…> --why "…"`         | Asks the user to keep a temporary install: a tool stays in the tool folder, a project package becomes a real devDependency                                                                          |                                                                                                                                        |
| `ckit installs list`                           | Temporary installs, kept ones, and approved installs that stay, with sizes                                                                                                                          |                                                                                                                                        |
| `ckit installs remove <name> --forget`         | Drops a recorded install from the list without touching the disk                                                                                                                                    |                                                                                                                                        |

`add` and the project form of `remove` and `keep` run under the memory guard on their own; do not wrap them in `ckit guard run`.

## What the user is asked

Every prompt starts with the fate of what is being installed:

- `TEMPORARY install: …` — through `ckit installs add`; removed after the run.
- `STAYS on this machine: …` / `STAYS in this project: …` — every other command that installs: `npx <tool>` or `pnpm dlx` of something that is not on the machine (the copy is kept for later runs), `npm install`, `pnpm add <dep>`, `npm i -g`, `pip install`, `cargo install`, `apt install`, `playwright install`, and so on. Use these only when the user wants the thing to stay; for a one-off, `ckit installs add`.
- `Remote installer: …` — `curl … | sh` and the like; ckit can neither see nor undo what it does.
- `Claude proposes to KEEP …` / `Claude wants to REMOVE …` — changes to what the user already decided.

A description on the Bash call is quoted in the prompt as "Claude's note", so write one that says what the command is for.

## Refusals

| Message                                              | What to do                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| "do not install into node_modules by hand"           | `npm i --no-save` and friends are not tracked; use `ckit installs add --project`                                          |
| "say why"                                            | Add `--why "<reason>"`; the user reads it                                                                                 |
| "name the packages literally"                        | No variables, command substitution or `xargs`: the user must see the exact names                                          |
| "already on this machine" / "already installed"      | Use it. A different version is the user's decision                                                                        |
| "in <project>, … npm would delete/install/replace …" | `node_modules` and the lockfile are out of line, so a temporary install would change more than one package. Tell the user |
| "left in place: …" on `remove`                       | Same cause after the install. Give the user the command the receipt names                                                 |
| "the current permission mode … cannot ask"           | Tell the user what is missing; they can run the command themselves with `! <command>`                                     |
| "supports npm and pnpm projects"                     | Yarn and Bun projects have no temporary path yet. Tell the user; adding a dependency is their decision                    |

## Limits

- An install script that downloads more on its own (browser binaries, node-gyp headers) is not tracked.
- Installs hidden inside a script file, a Makefile or a `postinstall` are not seen; the rule above still applies to you.
- pip, cargo, gem, go, brew and system packages have no temporary path: they stay, and the prompt names the uninstall command.
- Nothing is removed automatically at session end. The next session lists what was left and `ckit installs remove --orphans` clears it.

The user can switch the rule off with `policy.installs: "allow"` in the ckit config or `CLAUDE_KIT_INSTALL_POLICY=allow`; that is theirs to do, not yours.
