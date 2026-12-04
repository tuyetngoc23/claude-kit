---
name: herdr
description: Show, apply or undo ckit's herdr profile on this machine. The profile is common herdr settings (theme, sorting, toasts), sidebar rows for Claude and Antigravity, labels that say why a pane waits (question, plan approval, permission, MCP input, background work), and session restore, with which herdr reopens each Claude session when it starts again. Use when the session start offers the profile, when the user asks to set it up, check it or undo it, when the herdr sidebar shows the wrong state or no reason for a waiting pane, when Claude sessions do not come back after herdr or the machine restarts, or when colors are missing in herdr, for example over `herdr --remote` from a terminal without 24-bit color.
argument-hint: 'status | apply [--colors truecolor|ansi] | off | decline | pane-colors [256|truecolor]'
allowed-tools: Bash(ckit herdr), Bash(ckit herdr status *)
---

# herdr profile

`ckit herdr $ARGUMENTS`

If `ckit` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ckit" herdr $ARGUMENTS`.

The profile is optional and belongs to one machine. It has four parts:

| Part                          | Where it goes                                                                        | What it is                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Common rules, for every agent | herdr's `config.toml`                                                                | `ui.status_indicators`, `ui.agent_panel_sort`, `ui.toast.delivery`, `theme.name`, `theme.auto_switch`                                                                            |
| Rules per agent               | `config.toml`, one `ui.sidebar.agents.rows_by_agent.<agent>` each                    | Sidebar rows for `claude` and `agy` (Antigravity); the last row is the reason a pane waits. Other agents keep herdr's                                                            |
| Wait labels                   | ckit's own Claude hooks, and a hook block in `~/.gemini/config/hooks.json` for `agy` | `❓ question`, `📋 plan approval`, `🔐 permission · <tool>`, `💬 MCP input`, `⏳ bg: …`, `⏰ N scheduled`                                                                        |
| Session restore               | ckit's own Claude hooks                                                              | A resume command per pane that runs Claude, `env CLAUDE_CONFIG_DIR=<dir> claude --resume <session> --effort <level>`, which herdr runs in the restored pane when it starts again |

## Commands

- `status` (the default): herdr's version and config file, which profile keys are in place, missing or different, whether the wait labels are on, for how many Claude panes herdr holds a resume command, the Antigravity hooks and the pane colors. It changes nothing.
- `apply [--colors truecolor|ansi]`: writes the profile keys into `config.toml`, records what was there, has herdr check the new file before it replaces the old one, reloads herdr, adds the Antigravity hook block where `~/.gemini/config` exists and turns the wait labels and session restore on. Without `--colors` it keeps the mode of the last `apply`, `truecolor` the first time.
- `off`: puts the recorded values back, removes the Antigravity hook block and turns the wait labels and session restore off. A key the user changed after `apply` is left as it is and named `kept`. herdr keeps a resume command it already holds until Claude exits in that pane.
- `decline`: records that the user does not want the profile, so no session offers it again.
- `pane-colors [256|truecolor]`: `256` adds a marked block to `~/.zshenv` or `~/.bashrc` that unsets `COLORTERM` inside herdr panes, so programs started there use 256 colors; `truecolor` removes that block. Without a mode it only shows which one is active.

## Rules

- The profile is the user's choice. `apply`, `off` and `pane-colors <mode>` are permission prompts. When the session start offers the profile, say in one sentence what it changes and run `ckit herdr apply`: the prompt is the user's answer. If they decline, run `ckit herdr decline` and do not bring it up again. If the permission mode cannot ask, stop and say so; the user can run `! ckit herdr apply`.
- Two machines can be involved. Theme, sidebar rows and toasts come from the config of the machine the herdr client runs on, which is the one the user sits at; labels are reported where the agents run. With `herdr --remote`, the profile is applied on both.
- After `apply`, tell the user: the wait labels and session restore work in Claude sessions started from now on, because a running session keeps the hooks it started with; Antigravity reads its hooks when it starts as well.
- Session restore brings back the conversation of each pane, on the account (`CLAUDE_CONFIG_DIR`) and at the effort it ran with, and every session then waits for a prompt. It does not bring back a turn in progress, background agents and shells, dev servers, or flags a session was started with. herdr holds a command only while Claude runs in the pane, so the user leaves the sessions open when they shut the machine down.
- Sessions did not come back after herdr or the machine restarted: run `ckit herdr status` and read the `session restore` line. A session has no command when Claude was closed in its pane before herdr stopped, when it had no prompt or answer since the profile was applied, or when it runs on an account without ckit. `herdr has it off` means `resume_agents_on_restore = false` under `[session]` in herdr's `config.toml`: that is the user's setting, tell them and do not change it. What herdr restored is in `herdr-server.log` next to its config.
- `apply` refuses a `config.toml` it cannot change safely, for example one that sets a profile key through a dotted key or an inline table, and names the line. Nothing is written then: show the user the line; they rewrite that key as a plain `key = value` line under a `[table]` header.
- Colors are missing: the user runs `ckit herdr status` in a pane themselves (the sample line with a 24-bit, a 256 and a 16-color block is printed on a terminal only) and says which blocks have color. A terminal without 24-bit color, such as Terminal.app before macOS 26, is best replaced by one that has it (iTerm2, Ghostty, WezTerm, kitty). While it stays in use: `ckit herdr apply --colors ansi` on that machine for herdr's own frame, and `ckit herdr pane-colors 256` on the machine the agents run on for what the panes show, then restart those agents. That machine then shows 256 colors locally too.
- On macOS before 26 nothing inside a pane tells which terminal shows it. Ask the user which terminal they use before choosing `--colors`.
- The sidebar shows a waiting pane as idle or done: herdr reads the state off the screen and can take a question for an empty prompt. ckit then repeats the label for the state herdr shows, so the last row still says `❓ question` or `📋 plan approval`; the icon and the sorting remain herdr's. Each miss is kept in `~/.local/state/claude-kit/herdr/misses/` (the last five: the rule herdr matched, the pane's height, the last screen lines). Point the user to these files for a bug report to herdr; do not send anything yourself.
- Report the result in at most 5 lines, with the files that were changed.
