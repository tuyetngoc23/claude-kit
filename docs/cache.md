# Caches and leftovers

`ckit cache` shows what Claude Code and other agents keep on the machine: how large it is, who removes it and when, and what could go now. `ckit cache clean` removes the leftovers that nothing uses any more, and only the list you agreed to. Nothing of this runs by itself: no hook looks at the disk and no session start mentions it. `/ckit:cache` shows the report and tells Claude how to clean.

| What                                      | Where                                                                                       | Who removes it                                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Conversations and session state           | `<config dir>/projects/` and the folders beside it                                          | Claude Code, after `cleanupPeriodDays` (30 unless set), and only in a config directory a session runs on. Your data: ckit never removes it |
| A config directory nobody uses any more   | `~/.claude`, `~/.claude-*`, `CLAUDE_CONFIG_DIR`                                             | Nobody. ckit shows the day it was last written and leaves the decision to you                                                              |
| Claude Code binaries                      | `~/.local/share/claude/versions/`                                                           | Claude Code keeps the ones in use and a few spares. `clean` removes one that is left and unused (`claude-versions`)                        |
| Plugin versions                           | `<config dir>/plugins/cache/`                                                               | Claude Code, 14 days after a version was replaced, where a session runs. `clean` removes what that leaves behind (`claude-plugins`)        |
| MCP logs                                  | `~/.cache/claude-cli-nodejs/<project>/mcp-logs-<server>/`                                   | `clean`, 30 days after the last write (`claude-logs`)                                                                                      |
| Temp files of sessions                    | `/tmp/claude-<uid>/`                                                                        | The system, when it empties `/tmp`. ckit leaves them: a resumed session still needs its scratchpad                                         |
| Profiles of headless Chrome runs          | `scoped_dir*` in `~/.config/google-chrome-headless/` and `~/.cache/google-chrome-headless/` | Nobody: a run that is killed leaves its profile. `clean` removes it (`chrome-headless`)                                                    |
| npx copies                                | `~/.npm/_npx/`                                                                              | Nobody. `clean`, 30 days after the last read (`npx`)                                                                                       |
| Antigravity (`agy`)                       | `~/.gemini/antigravity-cli/`                                                                | agy prunes its own logs and plugin versions; the rest is your conversations. ckit only reports it                                          |
| Package caches of npm, pnpm, yarn and bun | shown by `ckit cache --all`                                                                 | The tool's own cleaner, which the report names. They belong to every project, so ckit only reports them                                    |

A leftover goes only when it is unused, and that has one meaning per group:

| Group             | Unused means                                                                                                                                       | Days (`cache.unusedDays`)           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `claude-versions` | No session, version lock or process uses the binary, the `claude` command does not start it, and it is not the newest spare (`cache.keepVersions`) | 1 since it was last started         |
| `claude-plugins`  | No list of installed plugins names the folder, no live session has it loaded, and every running Claude started after it was replaced               | 14 since it was replaced            |
| `claude-logs`     | A log file that carries its date in its name                                                                                                       | 30 since it was written             |
| `chrome-headless` | No browser holds the profile's lock, and no process has a file open in it or names it                                                              | 1 since anything inside was written |
| `npx`             | No process runs from the copy, and you did not keep it through the install guard                                                                   | 30 since a file inside was read     |

`--older <days>` sets one number for every group of a run and `cache.unusedDays` one per group. Neither goes below one day (14 for plugin versions), so nothing that was used in the last 24 hours is ever removed. Where the last use is a read or a start, ckit waits one day longer, because a filesystem notes a read at most once a day. What ckit cannot judge counts as in use: a record of Claude Code it cannot read, a process list that does not show every process, a session of another machine or container. Such a group stays as a whole, and the report says why.

Never removed: conversations and session state, memory, settings and credentials, installed plugins with their data and marketplaces, a binary that runs or that `claude` starts, anything of another agent, shared package caches, the temp files of sessions, and an npx copy you kept through the install guard. The items come only from listing a few fixed folders for names of a known form. No path is taken from a file, a variable or an argument, and nothing is reached through a symlink.

A clean has two steps:

1. `ckit cache clean` is a dry run. It removes nothing, lists what would go and why the rest stays, and writes that list down under an id that is good for 30 minutes and for one use.
2. `ckit cache clean --plan <id>` removes that list. Inside a session the session guard makes it a permission prompt that names how many items of which group go; in a terminal the command asks by itself. Every item is then judged again, and it goes only if it is on the list, still unused and still the same file or folder. A folder is renamed to `<name>.ckit-trash-<id>` before it is removed, so that an interrupted clean leaves nothing half-empty under a name its owner knows. The receipt says what was removed, what stayed and why, and what failed.

Where nobody would be asked, the second step is refused: in the permission modes `bypassPermissions` and `dontAsk`, as an inline command of a skill, and in `auto` mode, where Claude Code answers the question of a hook by itself. `--yes` is refused from Claude as well: it is your own word, for `! ckit cache clean --plan <id> --yes`.

```json
"cache": {
  "unusedDays": { "chrome-headless": 3, "npx": 60 },
  "keepVersions": 2,
  "clean": ["claude-logs", "chrome-headless"],
  "configDirs": ["/data/claude-work"]
}
```

`clean` names the groups a clean covers (all five by default), `keepVersions` how many spare binaries stay, and `configDirs` config directories that ckit does not find by itself: it knows the default one, the ones in the home directory, and the ones that running sessions were started with.

Limits:

- On macOS, and on Linux without `/proc`, binaries and npx copies are reported and not removed, because ckit cannot tell there which process runs which file. Headless Chrome profiles are cleaned on Linux only, where `/proc` or `lsof` answers. On a real Mac (macOS 15.5) a clean has run in a home directory made for the test, not in one that is in use.
- As root, in a container, in WSL and in a sandbox ckit only reports.
- The prompt of the session guard needs ckit's hooks. In a config directory without the plugin only Claude Code's own permission prompt stands before the command.
- The npx rule goes by the time of the last read that the filesystem keeps: `relatime` is enough, and with `noatime` the group is only reported. A backup or an indexer that reads the files makes a copy look used, which errs on the safe side. Removing a copy means that the next `npx <tool>` installs it again, and the install guard asks.
- Only the two `google-chrome-headless` folders are looked at, not Chromium or another channel.
- Claude Code's records are read the way version 2.1.358 writes them. A record in a form ckit does not know makes its group stay.
