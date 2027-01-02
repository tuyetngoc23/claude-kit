# Install, update, uninstall

## Install

From GitHub (Claude Code clones the marketplace itself; a private repository needs git credentials on the machine):

```sh
claude plugin marketplace add tuyetngoc23/claude-kit
claude plugin install ckit@ckit
```

From a local checkout (edits take effect on the next session or after `/reload-plugins`):

```sh
claude plugin marketplace add /path/to/claude-kit
claude plugin install ckit@ckit
```

Try it in one session without installing anything:

```sh
claude --plugin-dir /path/to/claude-kit/plugins/ckit
```

`install.sh` wraps the local install for one or more `CLAUDE_CONFIG_DIR`s, adds the `Bash(ckit *)` permission, `GIT_OPTIONAL_LOCKS=0` under `env` and, unless you set it yourself, an `attribution` that stops Claude Code from asking for a line that credits Claude ([Git](git.md)) to `settings.json`, links `~/.local/bin/ckit` and can register the skills for Antigravity (`--antigravity`). On a machine that has herdr it points to the [herdr profile](herdr.md) and applies nothing of it. Running it again is safe: it changes only what is missing, and it leaves a `settings.json` it cannot read as it is.

Requirements: Node 20 or newer on PATH. ckit installs nothing. The plugin lists no npm packages and ships no lockfile, so Claude Code, which installs what a plugin lists, adds no `node_modules` to it; the `package.json` and lockfile at the top of this repository are for developing ckit only. TypeScript and Prettier belong to each project, and ckit uses the copy the project has:

- The comment rule and the hooks need neither: script files are read by ckit's own lexer.
- `ckit reuse` reads declarations with the project's TypeScript, or without one with a built-in reader. The built-in reader expects formatted code, a top-level statement at column 0 or after a semicolon, and reads `/` after `)` or `}` as division; the tests compare it with TypeScript on the same code.
- The type-check of `ckit verify` needs the project's own TypeScript and is skipped without it. TypeScript 7 has nothing to call: its type-check is skipped and says so.
- The format check of `ckit verify` needs the project's own Prettier and is skipped without it.

`CLAUDE_KIT_TYPESCRIPT` can name another directory with `node_modules/typescript`, a global install is used as well, and `ckit doctor` shows which copy is in use.

Disable the plugin for one project with `.claude/settings.local.json`:

```json
{ "enabledPlugins": { "ckit@ckit": false } }
```

## Supported platforms

| Platform                                                           | What works                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Linux with a systemd user manager                                  | Everything. Heavy jobs run in a memory-capped scope.                                                                                                                                                                                                                                                                                                                                                                                       |
| macOS, and Linux without systemd (containers, WSL without systemd) | Everything except the memory cap and the grant, which need cgroups. Heavy jobs queue across sessions, run at low priority, are measured, and are stopped when the machine runs short of memory (see [Memory guard](memory-guard.md)); `ckit serve`, `ckit guard release` and the cleanup at the end of a session work as they do on Linux; what a job leaves behind is killed (on macOS as far as it is still tied to the job, see there). |
| Windows                                                            | Use WSL2, which behaves like Linux. Native Windows is not supported: the memory guard needs `ps` and `nice`, package managers are started without a shell, and there is no `ckit.cmd`.                                                                                                                                                                                                                                                     |

bash or zsh makes no difference. Hooks are started as `node <file>` without a shell and the skills only call the `ckit` Node CLI; `install.sh` needs bash, which macOS and Linux have, and can be started from any shell. Because hooks start `node` directly, Node has to be on the PATH that Claude Code itself runs with: with nvm, fnm and the like, start Claude Code from a shell in which `node -v` works.

The git, install and queue rules read a command the way macOS runs it. They look behind `caffeinate`, `arch`, `xcrun`, `taskpolicy`, `sandbox-exec` and `script`, and take `gtimeout` or `gsed` for the tool without the `g`. A file counts by its name on the disk: `README.MD` is `README.md` where the disk does not tell the two apart, and `/tmp` is `/private/tmp`. What a command hands to another program as text is not read, on any system: `echo '…' | sh`, `osascript -e '…'`.

## Updating

A release is a new version number in `plugins/ckit/.claude-plugin/plugin.json`, which Claude Code compares with the installed one. [`plugins/ckit/CHANGELOG.md`](../plugins/ckit/CHANGELOG.md) says what changed, with "Upgrade notes" where you have to do something.

Installed from GitHub:

```sh
claude plugin update ckit@ckit
```

Run it once in every config directory that has ckit (`CLAUDE_CONFIG_DIR=<dir> claude plugin update ckit@ckit`), then start a new session. `/reload-plugins` is not enough: the `ckit` command of a running session stays the old copy. To get releases without asking, turn auto-update on once: `/plugin` → Marketplaces → ckit → Enable auto-update. If the update still reports the old version right after a release, refresh the catalog first with `claude plugin marketplace update ckit`.

Installed from a checkout:

```sh
git pull
./install.sh
```

Claude Code reads a checkout in place, so the pull alone changes what the next session loads; `install.sh` records the new version.

What an update does and does not touch:

- State (`~/.local/state/claude-kit`) and config (`~/.config/claude-kit`) live outside the plugin and are kept. The state remembers the newest ckit that has used it, and the first session after an update shows one line with the old and the new version.
- Sessions that are open during the update keep the copy they started with, which Claude Code removes only some days later; restart a session that stays open for long. Old and new sessions share the state, which is why a release keeps the previous format readable (see [Releasing](development.md#releasing)).
- `~/.local/bin/ckit`, the link `install.sh` makes, always points at the checkout whatever version the plugin has. Inside a session the plugin's own `ckit` comes first on PATH.
- `ckit --version`, `ckit doctor` and `claude plugin list` show the version in use.

To move a config directory from a checkout to GitHub or back, run the two `claude plugin` commands under [Uninstalling](#uninstalling) and install from the other source. State and config stay.

## Uninstalling

First let ckit remove what it installed temporarily, while it still has the record: ask Claude to run `ckit installs remove --orphans` in a session, or run `ckit installs remove` in a terminal, where it covers every session. The record, and the copies of `package.json` and the lockfile that put a project back, live in the state directory. Then, in every config directory:

```sh
claude plugin uninstall ckit@ckit
claude plugin marketplace remove ckit
```

Undo the herdr profile before the state directory is deleted, because what it puts back is recorded there: `ckit herdr off` puts herdr's `config.toml` back and removes the Antigravity hook block, and `ckit herdr pane-colors truecolor` removes the block from the shell startup file.

What `install.sh` added stays until you remove it: in each `settings.json`, `"Bash(ckit *)"` under `permissions.allow`, `GIT_OPTIONAL_LOCKS` under `env`, and `attribution`; the `~/.local/bin/ckit` link; and, with `--antigravity`, the entry in `~/.gemini/config/skills.json`. Delete `~/.local/state/claude-kit` for a clean slate, and `~/.config/claude-kit` if you do not want to keep your config, project notes and language policy.
