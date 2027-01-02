# claude-kit

`ckit` is a plugin for Claude Code. It keeps several sessions from overwriting each other, lets Claude commit or install only when you agree, and keeps heavy jobs from freezing the machine. It works in every project, and its own files stay outside your repositories.

## What it does

| Feature                                                         | In short                                                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [Parallel sessions](docs/sessions.md)                           | Two sessions can share a directory and its dev server; each waits only for files the other is changing.      |
| [Git rules](docs/git.md)                                        | Claude commits and pushes only when you ask, and never on a protected branch such as `main`.                 |
| [Install consent](docs/install-guard.md)                        | Nothing is installed without your yes, and one-off installs are removed after the run.                       |
| [Memory guard](docs/memory-guard.md)                            | Tests, builds and type-checks wait for free memory instead of freezing the machine.                          |
| [Checks and reuse](docs/reference.md#hooks-skills-and-commands) | Checks only what the session changed, and finds code other sessions have not committed yet.                  |
| [Time and tokens](docs/speed-and-tokens.md)                     | `ckit timing` and `ckit usage` show where time and tokens went; a speed policy saves round trips.            |
| [Caches](docs/cache.md)                                         | `ckit cache` shows what agents keep on disk and removes what nothing uses any more.                          |
| [herdr profile](docs/herdr.md)                                  | Optional, for [herdr](https://herdr.dev): labels on waiting panes, and sessions that reopen after a restart. |

The hooks work by themselves. Claude picks the skills when they fit; type `/ckit:` in a session to see them.

## Install

You need Node 20 or newer. Linux and macOS work; on Windows use WSL2. Only Linux with systemd has a hard memory cap ([platforms](docs/install.md#supported-platforms)).

```sh
claude plugin marketplace add tuyetngoc23/claude-kit
claude plugin install ckit@ckit
```

Start a new session and run `! ckit doctor` to see the rules in force.

**Reply language.** Out of the box, ckit tells Claude to answer in Vietnamese. Put your own rule into `~/.config/claude-kit/lang-policy.md`, or switch it off under [Settings](#settings).

**From a checkout of this repository**, `./install.sh` does the same and links `ckit` into `~/.local/bin` for your terminal. It adds to Claude Code's `settings.json` the permission `Bash(ckit *)`, `GIT_OPTIONAL_LOCKS=0`, and an `attribution` that stops Claude from crediting itself in commits. What you set yourself stays.

## When ckit asks, waits or refuses

| You see                                       | Why                                                                             | What you can do                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A question about a git command                | Your message did not ask for git, or the command is risky, such as a force push | Answer it, or say "commit and push" in your message                  |
| A refused git command                         | It would change a protected branch                                              | Use a working branch, or run it yourself with `! git …`              |
| A commit refused over your e-mail address     | Anyone can read it on github.com, so ckit wants a noreply address there         | `git config user.email <id>+<name>@users.noreply.github.com`         |
| `TEMPORARY` or `STAYS` in an install question | It says whether ckit removes the package after the run                          | Approve or decline                                                   |
| `session queue`: a call waits                 | Another session is changing that file, or two are already at work               | `ckit queue` shows who; `ckit queue release <session>` frees a place |
| Exit code 75                                  | There was not enough memory for a heavy job                                     | Close a program, or try again later                                  |

## Commands

Claude calls most commands itself. These are useful to you, as `! ckit …` in a session or in a terminal after `install.sh`:

| Command                     | What it shows                                          |
| --------------------------- | ------------------------------------------------------ |
| `ckit doctor`               | The rules, settings and tools in force in this project |
| `ckit queue`                | Who works in this directory, and who waits for what    |
| `ckit guard status`         | Free memory, and the jobs that run or wait             |
| `ckit installs list`        | What was installed for one task, and what stays        |
| `ckit timing`, `ckit usage` | Where time and tokens went                             |
| `ckit cache`                | What agents keep on disk, and what can go              |

`ckit --help` lists the rest.

## Settings

Settings for every project go into `~/.config/claude-kit/config.json`; `ckit config init` creates a file for the current project. For example, two more protected branches and up to three sessions at a time:

```json
{
  "policy": { "protectedBranches": ["qa", "hotfix/*"] },
  "sessionQueue": { "sideBySide": 3 }
}
```

To switch a feature off:

| Feature         | For good, in the file                  | For one session                   |
| --------------- | -------------------------------------- | --------------------------------- |
| Git rules       | `"policy": { "git": "allow" }`         | `CLAUDE_KIT_GIT_POLICY=allow`     |
| Install consent | `"policy": { "installs": "allow" }`    | `CLAUDE_KIT_INSTALL_POLICY=allow` |
| Session queue   | `"sessionQueue": { "enabled": false }` | `CLAUDE_KIT_SESSION_QUEUE=off`    |
| Memory guard    | `"memoryGuard": { "enabled": false }`  | `CLAUDE_KIT_MEMORY_GUARD=off`     |
| Language policy | `"langPolicy": { "enabled": false }`   | `CLAUDE_KIT_LANG_POLICY=off`      |
| Speed policy    | `"speedPolicy": { "enabled": false }`  | `CLAUDE_KIT_SPEED_POLICY=off`     |

The [schema](plugins/ckit/config/claude-kit.schema.json) has every setting, the [reference](docs/reference.md) every environment variable and where files live.

## Updating

```sh
claude plugin update ckit@ckit   # installed from GitHub
git pull && ./install.sh         # installed from a checkout
```

Then start a new session. The [changelog](plugins/ckit/CHANGELOG.md) says what changed.

**Coming from an older version?** ckit no longer sets up Opus Plan Mode or model presets. If it did for you, pick a model with `/model`, then delete `advisorModel` and the `ANTHROPIC_CUSTOM_MODEL_OPTION…` keys under `env` from Claude Code's `settings.json`.

## Uninstalling

Let ckit clean up first, in a session: `! ckit installs remove --orphans`, and `! ckit herdr off` if you use the herdr profile. Then, in a terminal:

```sh
claude plugin uninstall ckit@ckit
claude plugin marketplace remove ckit
```

Your settings in `~/.config/claude-kit`, ckit's records in `~/.local/state/claude-kit` and [what `install.sh` added](docs/install.md#uninstalling) stay until you delete them.

## More

- [Install, platforms, updating and uninstalling in detail](docs/install.md)
- [Reference: hooks, skills, commands, files, environment variables](docs/reference.md)
- [Development and releasing](docs/development.md)

## License

MIT
