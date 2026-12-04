---
name: model-presets
description: Show or switch ckit's model presets, which pair Claude Code's plan-mode model switch with its advisor. `opus-plan` plans on Sonnet, takes advice from Opus and implements on Haiku; `fable-plan` plans on Opus, takes advice from Fable and implements on Sonnet. Use only when the user asks to turn a preset on or off, asks which models this setup runs on, or asks why the advisor is not being consulted.
argument-hint: 'status | use <opus-plan|fable-plan> | off  [--config-dir <dir>]'
allowed-tools: Bash(ckit model), Bash(ckit model status *)
---

# Model presets

`ckit model $ARGUMENTS`

If `ckit` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ckit" model $ARGUMENTS`.

A preset is two Claude Code settings, written with aliases so the versions follow Claude Code:

| Preset       | `model`    | `advisorModel` | In plan mode | Otherwise | Advisor |
| ------------ | ---------- | -------------- | ------------ | --------- | ------- |
| `opus-plan`  | `haiku`    | `opus`         | Sonnet       | Haiku     | Opus    |
| `fable-plan` | `opusplan` | `fable`        | Opus         | Sonnet    | Fable   |

Claude Code itself switches the model when a session enters or leaves plan mode, and consults the advisor on its own before it commits to an approach, when it is stuck, and before it reports a task as done.

## Commands

- `status` (the default): the presets, which one each config directory has, any key that was changed since, and what keeps the advisor off.
- `use <preset>`: writes `model` and `advisorModel` into the `settings.json` of the config directory (`$CLAUDE_CONFIG_DIR`, else `~/.claude`; `--config-dir` names another one and can be repeated) and records what was there before.
- `off`: puts the recorded values back. A key the user changed after `use` is left as it is and named.

## Rules

- Switch only when the user asks for it. `use` and `off` are permission prompts: the model a session runs on, and what it costs, are the user's decision. If the prompt is declined, or the permission mode cannot ask, stop and say so; the user can run the command with `! ckit model …`.
- After `use`, tell the user: new sessions start with the preset; in this session they type `/model <model>` and `/advisor <advisor>` themselves (you cannot run slash commands); an open session may get the advisor at once.
- `/model` has an "Opus Plan Mode" row when `install.sh` added it: that row is `opusplan`, the model `fable-plan` sets. A row picks the model only and becomes the default for new sessions; the advisor still comes from `/advisor` or `use`.
- The planning model runs in plan mode only. For work with more than one step, plan first (Shift+Tab, or `claude --permission-mode plan`); outside plan mode every turn runs on the implementing model.
- `/status` names the model plan mode runs on (Claude Code 2.1.329 or newer): point the user to it when they ask which model is planning. Automatic compaction in plan mode runs on that planning model as well (2.1.326 or newer), Opus with `fable-plan` and Sonnet with `opus-plan`, so it costs more there than outside plan mode.
- `fable-plan`: Fable as the advisor can bill to usage credits. If Claude Code asks for that consent, the user gives it with `/model fable` and then runs `ckit model use fable-plan` again, because `/model fable` saves `fable` as the model. Past 200k tokens in a conversation, plan mode stays on Sonnet.
- The advisor is not consulted: run `status`. A line `advisor off: <VARIABLE> is set` names the cause; `overridden:` means another model was put in place of the preset's. Without such a line, look for Claude Code's own notice when the session starts, and check `/advisor`.
- Each advisor call reads the whole conversation again at the advisor's rate, uncached. Suggest `/clear` between tasks when the conversation is long; do not call the advisor more often to be safe.
- Report the result in at most 5 lines, with the file that was changed.
