# claude-kit

Shared Claude Code tooling packaged as a plugin marketplace. One plugin, `ckit`, carries hooks, skills and a small CLI, so every project gets the same guard rails without copying files into it and without anything being committed to the project's repository.

## What the plugin does

| Piece                                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-guard` hook                         | Records which files each Claude session touches and keeps a baseline copy so checks cover only that session's work. Lets Claude write with git only on working branches and only when the user asked for it (see [Git](#git)), blocks destructive deletes and watch-mode runners when several sessions share one working tree, and asks the user before any command that installs or downloads something. Tells a session, in one line, when a file it starts to change already holds someone else's uncommitted changes, and refuses a test against the dev server of another checkout of the same repository. |
| `memory-guard` hook + `/ckit:memory-guard`   | Runs heavy jobs (tests, builds, headless Chrome, type-checks, installs) in a memory-capped systemd scope, queues them across sessions and kills leftovers. `ckit serve` gives every directory one dev server that all its sessions share; a server or a headless browser that nobody uses stops by itself.                                                                                                                                                                                                                                                                                                      |
| `session-queue` hook + `/ckit:session-queue` | Sessions that run on their own (`acceptEdits`, `auto`, `bypassPermissions`, `dontAsk`, headless runs) share a directory two at a time: both work, and an edit or shell call waits only for a file the other one changed in the turn it is in. A third session waits until one of the two is done and its work is committed and pushed. Reading and searching never wait, waiting uses no tokens, and `ckit queue` shows who works there and who waits for what (see [Taking turns](#taking-turns)).                                                                                                             |
| `ckit stage`, `ckit draft`                   | For sessions that share a working tree. `ckit stage` puts into the index what this session changed, of a file another session changed too only its own part, and checks that the staged files stand without what stays behind. `ckit draft` makes a change in several steps in copies and puts it into the files in one go, merged with what changed meanwhile (see [Two sessions, one working tree](#two-sessions-one-working-tree)).                                                                                                                                                                          |
| `install-guard` hook + `/ckit:install-guard` | Nothing is installed without consent. Every install prompt says whether the thing is `TEMPORARY` or `STAYS`; `ckit installs add` installs what a run is missing through a throwaway cache, `ckit installs remove` takes it away again and prints what is left on disk, and the Stop hook holds Claude to it.                                                                                                                                                                                                                                                                                                    |
| `lang-policy` hook                           | Injects your language convention at session start and into every subagent (reply language, comment language). Editable per machine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `speed-policy` hook                          | States a short working rule at session start and to every subagent: ask for everything a step needs in one message, do not look twice, cut long output where it is produced, give wide searches to agents. Tells the user in one line when a plan was approved at effort `max`. Editable per machine.                                                                                                                                                                                                                                                                                                           |
| `subagent-context` hook                      | Gives Explore and Plan agents the project's `AGENTS.md` / `CLAUDE.local.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `/ckit:verify-changes`                       | Checks only the session's changes: comment rule, file size cap, Prettier, ESLint, translation key parity, reuse warning, type-check, with the uncommitted files of other sessions checked along; `--tests` and `--build` run related tests and a build through the adapter.                                                                                                                                                                                                                                                                                                                                     |
| `/ckit:parallel-reuse`                       | Lists uncommitted declarations written by other sessions or agents so new code imports them instead of duplicating them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/ckit:project-map`                          | Live repository snapshot (branch, runtimes, key versions, drift, peer conflicts, source tree) plus the project's own notes created with `ckit map init`.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/ckit:code-comments`                        | The comment rule: English only, at most two lines, explain why.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/ckit:split-work` + `ckit:worker` agent     | Builds the parts of an approved plan with agents side by side: one owner per file, a written contract where parts meet, no tests or builds inside a worker, then one review and one verification of the combined result by the main session.                                                                                                                                                                                                                                                                                                                                                                    |
| `ckit model` + `/ckit:model-presets`         | Two model presets built on Claude Code's own plan-mode model switch and advisor: `opus-plan` (Sonnet plans, Opus advises, Haiku implements) and `fable-plan` (Opus plans, Fable advises, Sonnet implements). One command switches, another puts back what was there.                                                                                                                                                                                                                                                                                                                                            |
| `ckit herdr` + `/ckit:herdr`                 | Optional profile for a machine that runs agents in [herdr](https://herdr.dev): common settings, sidebar rows for Claude and Antigravity, labels that say why a pane waits (question, plan approval, permission, background work), and Claude sessions that reopen when herdr starts again. A session offers it once, nothing is written before the user agrees, and one command puts everything back.                                                                                                                                                                                                           |
| `ckit cache` + `/ckit:cache`                 | Shows what Claude Code and other agents keep on the machine (config directories, binaries, plugin versions, logs, profiles left by headless Chrome runs, npx copies) and who removes it. Removes the leftovers that nothing uses any more, after a dry run and your consent; never conversations, settings, installed plugins or anything in use (see [Caches and leftovers](#caches-and-leftovers)).                                                                                                                                                                                                           |
| `ckit timing`                                | Shows where the time of a session went, read from Claude Code's transcript: model, tools, agents and waiting for you, requests by effort and in plan mode, how many requests only looked something up, and the slowest steps.                                                                                                                                                                                                                                                                                                                                                                                   |
| `ckit usage`                                 | Shows where the tokens went, read from Claude Code's transcripts: requests, tokens and their cost at list prices by day, model, effort and permission mode, what agents took, how much a request reads, and how approved plans were built.                                                                                                                                                                                                                                                                                                                                                                      |

The session guard and the memory guard apply the same rules to the inline commands of skills and slash commands (`` !`…` ``), which Claude Code runs while it loads the skill, not through the Bash tool. Nobody can be asked at that moment, so a command that would be a permission prompt is refused there, and Claude is told to run it with the Bash tool. This needs Claude Code 2.1.332 or newer; an older one ignores these two hooks. A session guard that cannot load, because one of its files is broken, asks before every shell command instead of letting it run unchecked: the prompt names the broken file, and approving it runs the command. Where nobody can be asked the command is refused. Shell commands are refused outright only when the hook cannot start at all (no `node` on the PATH of Claude Code) or times out. File edits keep working, and `/plugin` can switch ckit off.

Adapters pick the right tools per package: `angular` (Angular compiler, Karma, `ng build`), `next` (tsc, vitest or jest, `next build` from Next 16 on), `vite` (tsc, vitest or jest, `vite build`, Storybook), `node` (tsc, `tests.command`). Monorepos are handled package by package.

## Sessions side by side

Several sessions can work in one working tree at the same time. They do not talk to each other, which would cost tokens on every turn; ckit keeps them out of each other's way instead.

- **One dev server per directory.** `ckit serve ensure -- <command>` starts the server, or answers with the URL of the one that already runs for that directory, whoever started it. Sessions therefore share one server and one browser target instead of each opening its own on the next port. The hook sends a bare dev-server command, and one wrapped in `ckit guard run`, to this command, and refuses a `kill` aimed at a dev server. The server belongs to no session: it stays up when a session ends and stops after 15 minutes without use (`memoryGuard.idleSeconds.serve`).
- **Another directory never shares it.** A server belongs to the working tree and the package it was started in. A second checkout of the same repository gets its own server on its own port, and a command that names a local URL served from the other checkout is refused unless it only searches for or prints the URL, because the result would say nothing about this one (`policy.otherCheckoutPorts: "allow"` lifts this).
- **One headless browser per session, gone when the work is.** A browser started under `ckit guard run --label chrome` is stopped by `ckit guard release --label chrome`, after 5 minutes without a debugger connection (`memoryGuard.idleSeconds.chrome`), and when the session ends, its main process included.
- **A note when two sessions change one file.** The first time a session changes a file that already holds uncommitted changes, it is told in one line whose they are, or that no session recorded them. For sessions that run on their own the session queue goes further: one of them changes such a file at a time, and each can commit its own part of it (the next two sections).

### Taking turns

Sessions that edit on their own in one working tree get in each other's way: one rewrites a file the other is in the middle of, and the commit of one takes half of the other's work along. The session queue keeps them apart with as little waiting as that takes. Two sessions work in a directory at the same time, or up to four if you set that, and wait only for each other's files; one more waits for a place.

- **Who queues.** A session in `acceptEdits`, `auto`, `bypassPermissions` or `dontAsk` mode (`sessionQueue.modes`), and every headless run (`claude -p`) that is not in plan mode. A session in `default` or `plan` mode neither waits nor holds a place: there you approve each change yourself.
- **What takes a place.** A session takes a place with its first call that is more than a lookup: an edit of a file in the checkout, or a shell line that is not read-only, such as a test, a build, a script or `git stash`. Reading, searching, read-only shell lines and read-only git never wait. Neither do `git add`, `commit`, `push` and `fetch`, `ckit stage`, and taking a draft: they change no working file and are how a turn gets finished. The same goes for git commands that change only the index: `git apply --cached`, `git restore --staged`, `git reset <paths>` and `git rm --cached`. A session that only looks never takes a place.
- **Work in another clone.** The queue belongs to the directory a session was opened in. A shell line that does all of its work in another clone or worktree (`cd <that clone> && …`, `git -C <that clone> …`) takes no place and never waits, whatever it runs there. A line that also names a path of the session's own checkout counts as work in it.
- **Several work at once.** The first sessions in the queue all work: two by default, up to four with `sessionQueue.sideBySide`. A call that changes files says which: an edit its file, a shell line the targets ckit can read from it, `ckit draft put` its drafts. It runs at once, unless another session changed one of those files in the turn it is in; then it waits until that turn is over. A commit is not needed for that. The call then runs, and the session is told which files changed and to read them again before it edits on top. When sessions wait for a file of each other, two of them or more in a ring, the one that came first goes on and is told to keep the others' changes.
- **Scripts.** A shell line whose targets ckit cannot read, such as a script, a formatter or a code generator, runs at once. ckit compares the working tree before and after it, records what it changed for the session, and when one of those files holds uncommitted work of the other session, both sessions are told right away.
- **Commands for the whole tree.** A git command that changes the branch or the tree (`switch`, `pull`, `merge`, `rebase`, `reset`, `stash`, `restore` of working files) and an install into the project run only while the session is alone in the directory. Such a command waits until the other sessions are done and their work is committed and pushed, and no further session starts in the meantime.
- **What needs your yes is asked at once.** A command that ckit's git or install rules ask you about is not held back first. The permission prompt comes right away and names the sessions the command would have waited for; with your yes it runs now, beside them, also when it changes the branch or the whole tree. In a headless run nobody can answer, so there it waits.
- **How it waits.** The call is held back by its hook, so a waiting session uses no tokens. In a session you watch, the first wait of a turn comes back after 20 seconds: Claude tells you in one line whom the session waits for and why, and makes the call again. In a herdr pane the label `⏳ queue · <session>` says the same while the call waits. A session whose waiting call you stopped is told at its next call what that call had waited for. After `sessionQueue.waitMinutes` (45) the call comes back to Claude with the request to make it again, and the session keeps its place. A session that ends its turn instead is sent back to make the call, once for every such round. That round keeps Claude Code's prompt cache, which lasts an hour, from running out: it costs a few cents, and reading a long conversation in again after the cache is gone costs far more. A value up to 715 makes the call wait in one piece.
- **When the next session starts.** When one of those at work is done: its turn is over and every file it changed since it took its place is committed and on a remote (`sessionQueue.release: "pushed"`, the default). A shell command the session left running in the background does not keep its turn open. In a repository without a remote, committed is enough. With `"turn"` the end of the turn is enough, as it is in a directory that is no git repository. A file both sessions changed counts for a session only while a part of its own is left uncommitted in it. A session whose process is gone is passed at once. The session that starts is told who was ahead and which files they changed.
- **Git stays your call.** The queue watches git and grants nothing: Claude commits and pushes when your message asked for it and never on a protected branch (see [Git](#git)). A session that others wait for is told so once in a turn and names the files it leaves uncommitted, and when it stops with such files you get one line that says how many sessions wait and how many of the files also hold changes of the other session. Ask it to commit and push, do it yourself, or run `ckit queue release`, which takes the session that is done out of the queue; while none is done, or more than one, it wants the one to take out: its name, the start of its id or its number, as `ckit queue` prints them. Inside a session `release` is a permission prompt.
- **What you see.** `ckit queue` lists who works in the directory and on which files, who waits for which file of whom or for a place, and why: at work, waiting for you at a prompt, or done with files that are not committed or not pushed.
- **One at a time.** With `sessionQueue.sideBySide: 1` one session holds the directory, and every other one waits until its turn is over and its work is committed and pushed.

Limits:

- Not held back: tools of MCP servers that write files, the inline commands of skills, and a background shell task that goes on after its turn ended.
- A PowerShell line waits only for a write the policy can see, which is a known cmdlet that writes a file in the checkout or a git write. There is no list of PowerShell commands that only read.
- A session that was closed holds nothing. The next one starts and is told which files the closed one changed.
- On a protected branch, and under `policy.git: "readonly"`, `pushed` means that the queue waits for you: commit and push, or run `ckit queue release`.
- A subagent that waits long keeps its parent session idle, and the prompt cache of that session still runs out after an hour.
- A queue hook that cannot load holds nothing back. A hook that is stopped while a shell call waits, at its limit of 12 hours for example, blocks that call and Claude makes it again; an edit call is let through in that case, so that a session can always repair a broken file.
- `CLAUDE_KIT_SESSION_QUEUE=off`, or `sessionQueue.enabled: false`, switches the queue off.

### Two sessions, one working tree

Two sessions that work side by side change the same files on disk and share one branch and one index. ckit adds what that takes: a commit of one session's work alone, a larger change that appears at once, and a check that the work of both still builds together.

- **`ckit stage`: a commit of one session.** `ckit stage` puts into the index what this session changed and nothing of the other one: files only it changed as a whole, and of a file both changed only its own part. The working tree is not touched. `git commit -m "…"` without file names then commits exactly that, and the other session's changes stay behind, unstaged. To tell the parts apart, ckit keeps a copy of a shared file each time it passes from one session to the other and builds one session's part from those copies with a three-way merge. Changes that touch, such as two imports on neighbouring lines or a key added at the end of the same object, cannot be told apart: that file is left out with the reason, and goes in after the other session's commit, or in a commit of both that you make. Changed files that no session has on record, as after a script that ran while the session was alone in the directory, are named and left to `git add`. Before it names the commit, `ckit stage` type-checks the staged content where it is, with the index laid over the working files and nothing copied; in a package without TypeScript it checks that every relative import of a staged file is in the index. A commit that needs something left behind is caught there, and `ckit stage --check` runs the check alone. `ckit stage` counts as a git write: it runs unasked only in a turn whose message asked for git (see [Git](#git)).
- **`ckit draft`: a change in several steps goes in at once.** A change that takes several edits, or that spans files which only work together (an export and its callers), would leave the tree half done between the edits, under a running dev server and under the other session. `ckit draft take <files> --to <folder>` copies the files out of the tree, Claude edits the copies, and `ckit draft put` writes all of them into the working tree in one go, or none. When a file changed since the take, the put merges: changes in other places are kept, and Claude is told their lines and to read the file before it builds on it. Where both changed the same place nothing is put: the draft is rebuilt as the file is now, with the rest of the session's changes applied and that place marked with both versions, and Claude settles it once on top of the other change and puts again. It asks you instead when the other change alters logic its work relies on, when the result would no longer match the plan or your request, and the second time this happens for one file. A change in one step, a new file and a deletion are made directly.
- **`ckit verify` checks the other session's files along.** When another session has uncommitted files in a package this session changed, the type-check takes them as further roots in the same run. An error in such a file that is gone once this session's changes are taken back is a `FAIL` for this session. Every other error there, and every error in a file of a session that is in a turn right now, is a warning that names the session. Nothing forces a session to run the check.

Limits:

- The two sessions share one branch and one index. Changing the branch stays your decision, and the command that does it waits until the session is alone.
- A wait for a file lasts as long as the turn of the other session, also while that session waits for your answer.
- Drafts are advice to Claude, not a lock. A session that edits several files directly leaves the tree half done for seconds, or for the length of a wait. The dev server stays up, but a page can show an error meanwhile: far rarer, not never.
- A shared file can be split only where the changes of the two sessions do not touch.
- What a script changed is seen only after it ran. Two scripts at the same moment, or a file you save by hand just then, can be put down to the wrong session.
- Not seen at all: tools of MCP servers, a background command that writes after its call returned, a session in `default` mode, which is not in the queue, a commit you make yourself, and a pre-commit hook of the lint-staged kind, which hides the unstaged part of a file that is staged in part.
- The check of the staged files is a type-check. It runs no tests.
- The cross-check of `ckit verify` covers the packages this session changed, and TypeScript only.

## Git

Claude may write with git, but only where and when you want it. Reading (`status`, `log`, `diff` and the like) is never checked.

- **Working branches are open, protected ones are closed.** A command that would change a protected branch is refused, whoever asked for it: a commit while a protected branch is checked out, `git push origin HEAD:main`, `git branch -f main`, a merge into it or a rebase of it. A protected branch can still be brought up to date from its upstream (`git pull --ff-only`).
- **Only when you ask.** A git write runs without a prompt of ckit only in a turn whose message asked for git. In any other turn each git write is a permission prompt, so Claude cannot stage, commit, push or change branches on its own. `ckit stage` writes to the index and is judged as `git add` is. A message you type while Claude works belongs to the running turn: it can ask for git, and it keeps what that turn was already asked for unless it rules git out ("don't commit yet"). A plan you approve with "clear context" takes the request of the turn that made the plan into the turn that carries it out. The request ends with the turn: when an agent reports back later, or a scheduled wake-up starts a turn, the next git write asks again, also when you interrupted the turn that asked.
- **Risky operations always ask**, also in a turn that asked for git: a force push, deleting a remote branch, pushing tags, `--no-verify`, a `reset` that moves the branch, starting a rebase, `stash`, `clean`, `branch -D`, restoring files, amending a commit that is already pushed. So does switching branches while another session has uncommitted work in the same checkout, and a sweep (`git add -A`, `git commit -a`) that would take in files of another session; the prompt names the files. A `git add <file>` or `git commit -- <file>` of a file that holds uncommitted changes of two sessions asks as well, because it would take both: `ckit stage` stages the part of one. So does a commit that would take in what another session staged with `ckit stage` and has not committed yet.
- **ckit never approves in your place.** In a turn that asked for git it says nothing, and the command goes on to Claude Code's own permissions like any other shell command. In the permission modes `bypassPermissions` and `dontAsk`, and for the inline command of a skill, nobody can be asked: what would be a prompt is refused there, and Claude gives you the command to run yourself (`! git …`).

`policy.git` selects the mode, for every project in `~/.config/claude-kit/config.json` or per repository:

| `policy.git`                 | Git writes                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `working-branches` (default) | As described here                                                                      |
| `readonly`                   | Every git write is refused and `git fetch` asks; for a checkout nobody but you commits |
| `allow`                      | Not checked                                                                            |

**Protected branches.** In every repository `main`, `master`, `develop`, `dev`, `staging`, `production`, `release/*` and `deploy/*` are protected, and so are the default branch of each remote and `map.integrationBranch`. Repositories name their branches differently, so each one adds its own names in its config; `*` stands for any characters, and an entry that starts with `!` takes a name off the list:

```json
{ "policy": { "protectedBranches": ["hotfix/*", "qa", "!dev"] } }
```

`ckit config init --shared` creates the file that every clone and worktree of a repository reads (`ckit config path --shared` prints it). Unlike other lists, the entries of all config files add up. The list that counts is the one of the repository a command writes to, also when the session was started somewhere else or the command names another directory (`git -C ../other push`); a repository whose own config says `"git": "readonly"` stays read-only when a session from elsewhere writes to it. `ckit doctor` and the first lines of a session show the list in force. A remote that was added by hand has no default branch on record: `ckit doctor` names it, and `git remote set-head <remote> --auto` records it.

**What counts as asking.** The guard reads your message, not Claude's. It looks for the words git, commit, push, pull, merge, rebase, stash, cherry-pick, branch, amend, squash, PR and MR (and the Vietnamese words for push and branch); `checkout` and `fetch` are left out on purpose, because shops have checkout pages and web code calls `fetch`. A word that the message rules out ("don't push yet") does not count, and neither does a message a program wrote, such as a task notification. `policy.gitRequestWords` adds words of your own, for example the name of a slash command that commits. The guard only knows that the message named git; whether a command is the one you meant stays Claude's job, and a wrong guess ends in a prompt, never in a silent write. Only the matched words and the id Claude Code gives the message are kept, never the message; that id is how a later turn is told apart.

Refused in every turn: a git write by a subagent, because git writes belong to the main session; a command whose target ckit cannot tell (`--git-dir`, `GIT_DIR=…`, `cd "$DIR" && git …`, a remote or branch that comes from a variable, arguments fed in by `xargs`); a git write that follows a branch switch on the same line (`git switch -c x && git commit …`: the switch goes into a command of its own); forms that need a terminal (`add -p`, `rebase -i`); and what was refused before, such as writes to the git config, `remote add`, `update-ref`, `submodule`, git aliases and subcommands ckit does not know.

The guard reads command lines; it is not a sandbox. A script, `make`, `npm version` or a tool such as `gh` runs git where the guard does not look, and shell functions are not expanded (shell aliases are). A `permissions.deny` rule of Claude Code for a git command wins over everything here, so remove such rules where Claude should be able to commit. `CLAUDE_KIT_GIT_POLICY=readonly` closes git for one session. The text Claude is given at session start is `hooks/git-policy.md`; `~/.config/claude-kit/git-policy.md` replaces it.

## Install consent

Claude uses what is already on the machine. A command that would install, download or upgrade something is turned into a permission prompt (refused outright in a permission mode that cannot ask), and the first words of the prompt say what happens to it afterwards.

| Claude runs                                                                                              | Prompt                                               | After `ckit installs remove`                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ckit installs add --project <pkg> --why "…"` in an npm project                                          | `TEMPORARY`, with the reason                         | Nothing is left: `--no-save` with a throwaway download cache, `package.json` and the lockfile are never touched                                                                                                             |
| the same in a pnpm project                                                                               | `TEMPORARY`, with the reason                         | `package.json` and `pnpm-lock.yaml` are back byte for byte and the copy pnpm keeps in `node_modules/.pnpm` is deleted. The downloaded files stay in pnpm's shared store until `pnpm store prune`; the receipt says how much |
| `ckit installs add <pkg> --why "…"` (a command-line tool)                                                | `TEMPORARY`, with the reason                         | Nothing is left: it lived in ckit's own tool folder, not in the global packages                                                                                                                                             |
| `npx <tool>`, `pnpm dlx`, `bunx` of something not on the machine                                         | `STAYS`: the copy is kept for later runs             | Listed by `ckit installs list`; `ckit installs remove <name>` deletes an npx copy                                                                                                                                           |
| `npm install`, `pnpm add <dep>`, `npm i -g`, `pip`, `cargo`, `apt`, `playwright install`, `curl … \| sh` | `STAYS`, with the uninstall command where one exists | ckit does not remove these                                                                                                                                                                                                  |
| `npm i --no-save <pkg>`                                                                                  | Refused: use `ckit installs add --project`           |                                                                                                                                                                                                                             |

Keeping a temporary install is the user's decision as well: `ckit installs keep <name> --why "…"` is a prompt of its own. If Claude stops while something temporary is still installed, the Stop hook sends it back once to clean up and then tells the user; the next session lists what an interrupted one left behind (`ckit installs remove --orphans`).

A temporary project install is refused when `node_modules` and the lockfile are out of line (or an npm project has no current-format lockfile), because npm and pnpm would then change more than the one package. Yarn and Bun projects, pip, cargo, gem, go, brew and system packages have no temporary path: they stay, and the prompt says so. Installs hidden in a script file or a `postinstall` are not seen. Switch the rule off with `policy.installs: "allow"` or `CLAUDE_KIT_INSTALL_POLICY=allow`.

## Caches and leftovers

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

- On macOS, and on Linux without `/proc`, binaries and npx copies are reported and not removed, because ckit cannot tell there which process runs which file. Headless Chrome profiles are cleaned on Linux only, where `/proc` or `lsof` answers. No real Mac has run a clean yet; the tests describe such a machine.
- As root, in a container, in WSL and in a sandbox ckit only reports.
- The prompt of the session guard needs ckit's hooks. In a config directory without the plugin only Claude Code's own permission prompt stands before the command.
- The npx rule goes by the time of the last read that the filesystem keeps: `relatime` is enough, and with `noatime` the group is only reported. A backup or an indexer that reads the files makes a copy look used, which errs on the safe side. Removing a copy means that the next `npx <tool>` installs it again, and the install guard asks.
- Only the two `google-chrome-headless` folders are looked at, not Chromium or another channel.
- Claude Code's records are read the way version 2.1.335 writes them. A record in a form ckit does not know makes its group stay.

## Model presets

A preset names which model plans, which one advises and which one implements. It is two Claude Code settings, written with aliases (`haiku`, `opus` and so on) so the versions follow Claude Code's own releases:

| Preset       | `model`    | `advisorModel` | In plan mode | Otherwise | Advisor |
| ------------ | ---------- | -------------- | ------------ | --------- | ------- |
| `opus-plan`  | `haiku`    | `opus`         | Sonnet       | Haiku     | Opus    |
| `fable-plan` | `opusplan` | `fable`        | Opus         | Sonnet    | Fable   |

None of this is ckit's own machinery. Claude Code runs plan mode on Sonnet when the model setting is `haiku` and on Opus when it is `opusplan`, and its [advisor tool](https://code.claude.com/docs/en/advisor) lets the running model consult a stronger one before it commits to an approach, when it is stuck and before it reports a task as done. A plugin cannot set either key, so `ckit model` writes them into the `settings.json` of a config directory:

```sh
ckit model use opus-plan                               # $CLAUDE_CONFIG_DIR, else ~/.claude
ckit model use fable-plan --config-dir ~/.claude-work  # another config directory; repeatable
ckit model status                                      # what is active, what keeps the advisor off
ckit model off                                         # put back what was there before
```

`use` records the values it replaces and `off` puts them back; a key you changed in between with `/model` or `/advisor` is left alone and named. When Claude runs `use` or `off` in a session, the session guard turns it into a permission prompt, and refuses it in a permission mode that cannot ask. New sessions start with the preset; in a session that is already open, type `/model` and `/advisor` yourself. For one session and no change to any settings: `claude --model haiku --advisor opus`, or `claude --model opusplan --advisor fable`.

To pick a planning model without switching a preset, use `/model`. Haiku, the model of `opus-plan`, is always listed, and `install.sh` adds an "Opus Plan Mode" row: `opusplan`, the model of `fable-plan`. A row picks the model only, so add the advisor with `/advisor opus` or `/advisor fable`; like every `/model` pick, it becomes the default for new sessions. The row is Claude Code's custom model option, three keys under `env`. A `modelPicker` row would not show: Claude Code drops it as a copy of the Sonnet row that `opusplan` resolves to. There is room for one custom option, so an `ANTHROPIC_CUSTOM_MODEL_OPTION` you already set is kept, and `install.sh` says so. Installed without `install.sh`, add the keys to the config directory's `settings.json` yourself:

```json
{
  "env": {
    "ANTHROPIC_CUSTOM_MODEL_OPTION": "opusplan",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME": "Opus Plan Mode",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION": "Use Opus in plan mode, Sonnet otherwise (ckit: add /advisor fable for fable-plan)"
  }
}
```

What to know before relying on a preset:

- The planning model runs in plan mode only (Shift+Tab, or `claude --permission-mode plan`). Outside plan mode every turn runs on the implementing model, with the advisor to consult.
- The advisor is experimental, needs the Anthropic API (not Amazon Bedrock, Google Cloud's Agent Platform or Microsoft Foundry) and stays off when `DISABLE_TELEMETRY` or a similar variable stops Claude Code from fetching its feature flags. It fails without an error: Claude Code shows a notice and works on. `ckit model status` names the variables it finds.
- Each advisor call reads the whole conversation again at the advisor's rate, uncached, and Claude decides when to call. In a long conversation that is the larger part of the cost, so `/clear` between tasks.
- Entering or leaving plan mode switches the model, and the first turn after a switch reads the conversation without the cache. Planning at the start of a session is the cheapest.
- `/status` names the model plan mode runs on (Claude Code 2.1.329 or newer). Automatic compaction in plan mode runs on that planning model as well (2.1.326 or newer), Opus with `fable-plan` and Sonnet with `opus-plan`, so it costs more there than outside plan mode.
- `fable-plan`: Fable as the advisor can bill to usage credits. If Claude Code asks for that consent, give it with `/model fable` and run `ckit model use fable-plan` again, because `/model fable` saves `fable` as the model. Past 200k tokens in a conversation, plan mode stays on Sonnet.
- `--model`, `ANTHROPIC_MODEL` and a project's own `.claude/settings.json` take precedence over the user settings a preset is written to.

## Working faster

In a session most of the time is the model answering, not tools running. A lookup such as `grep` returns in milliseconds, but the round trip that asks for it takes seconds, and more at a high effort. ckit therefore works on the number of round trips and on the effort each one runs at, and measures both.

- **`ckit timing`** reads Claude Code's transcript of a session and prints where the time went: the model, tools, agents, background work, and waiting for you between turns, at questions and plan approvals, and at permission prompts. It adds the number of requests with their median and 90th percentile, the share spent thinking and in plan mode, each model and effort, how many requests made exactly one tool call and how many only looked something up, the time per tool, agents by type, model and effort, and the five slowest steps. `--last <n>`, `--since <date>` and `--until <date>` add the sessions of the directory up, so that two periods can be compared, and `--json` gives the numbers.
- **The speed policy** is a short text that the `speed-policy` hook states at session start and to every subagent: ask for everything the next steps need in one message, do not look twice, cut long output where it is produced and print the count, give a sweep over many files to search agents and read the lines they cite. It costs about 300 tokens per session and 200 per agent. `~/.config/claude-kit/speed-policy.md` and `speed-policy-agent.md` replace the bundled texts; `speedPolicy.enabled: false` or `CLAUDE_KIT_SPEED_POLICY=off` switches the hook off.
- **Effort where it pays.** A hook cannot change the effort of a session, but `/effort` takes effect at once, also while Claude works. When you approve a plan in a session that runs at effort `max`, one line reminds you that building rarely needs it (`speedPolicy.effortNote: false` turns the line off). With `speedPolicy.planEffort` set, for example to `"max"`, a question or a plan that comes up in plan mode at a lower effort brings one line as well, and the session is told to start Plan agents at that effort. The line cannot come earlier, when the prompt is sent, because Claude Code gives the effort only to the hooks of a tool call.
- **Agents at their own effort.** An agent that names no effort usually takes the one of the session that starts it, so in a session at `max` a search agent thinks at `max` about a `grep`. `"CLAUDE_CODE_SUBAGENT_EFFORT": "high"` under `env` in Claude Code's `settings.json` sets the level for such agents; it is Claude Code's own variable, read in version 2.1.332. `ckit doctor` shows whether it is set, and the "agents" row of `ckit timing` shows the model and effort each kind of agent really ran at.
- **A model for searches and one for building.** With `speedPolicy.exploreModel` set, for example to `"sonnet"`, the session is told to start every Explore agent with that model: a search reads and reports, and rarely needs the model that plans. With `speedPolicy.buildModel` set, for example to `"opus"`, approving a plan in a session that runs on a costlier model brings one line that names `/model opus`. A switch of model makes the next request read the whole conversation again, once, and the line says so. Both keys take `haiku`, `sonnet`, `opus` or `fable`.
- **A smaller context for the build.** A session that planned for a long time carries everything it read into the build, and every request of the build reads it again. With `"showClearContextOnPlanAccept": true` in Claude Code's `settings.json`, the approval dialog offers to clear the context, and the build starts from the plan alone. With `speedPolicy.clearContextTokens` set, for example to `250000`, a plan that comes up in a conversation of that size or more brings one line that says so and names the effort and the model to build with. The line comes with the plan and not after the approval, because the choice is made in the dialog. In the month of sessions this was measured on, clearing paid from about 250,000 tokens on and not below 150,000, because a long build is compacted sooner or later anyway.
- **`/ckit:split-work`** is the procedure for building the parts of an approved plan with agents side by side. The split is part of the plan you approve, no file belongs to two parts, and what crosses between parts is written down first. The `ckit:worker` agent edits only its files and runs no tests, builds or type-checks, because they would read the half-written files of the other workers. The main session then compares the changed files with the briefs, reads the whole diff, looks for duplicates with `ckit reuse --all` and runs `ckit verify --tests --build` once on the combined result. Logic where a mistake costs money, access or data, refactors across many files and debugging are not split.

How `ckit timing` counts:

- A request runs from the moment it was sent to its last block. A request without an answer (a retry after an overload error, an interrupted one) is counted as "no answer". A step of more than 15 minutes is counted as "stalled", a closed session or a sleeping machine, and not as time of the model or a tool.
- A tool call counts the wait it added after the answer was complete, hooks and the permission check included. A call that waited for your approval counts as waiting for you. Where steps overlap a moment is counted once, in the order model, no answer, tools, agents, questions, permission prompts.
- "Background work" is time the session spent waiting for a background agent or command to report.
- A request only looks something up when all its calls are `Read`, `Grep`, `Glob` or a shell command made only of programs that read (`grep`, `cat`, `ls`, `git log`, `sed` without `-i` and the like) with no redirect into a file. A command that cannot be parsed is not a lookup, and a PowerShell command is not classified.
- Claude Code records a hook run only when the hook printed something, and the Stop hooks, so the "hooks" row is less than the whole. Claude Code's own totals of a finished session are printed beside the measured ones.

The transcript format is internal to Claude Code and was read from versions 2.1.309 to 2.1.332; what a version does not record is reported as not recorded. The command only reads the transcripts in the config directory and prints numbers, tool names and one line about each of the slowest steps: the description of a command or its first line, or a file name.

## Token use

`ckit usage` reads Claude Code's transcripts of every project under a config directory and prints where the tokens of the last 7 days went:

- the requests, the tokens and their cost at the list prices of the API, in total and for each day;
- each model with its share and its cost per request, each effort, and each permission mode of the main thread;
- agents by type, model and effort, with the cost of one run;
- how much a request of the main thread reads on average, how much the first request of a session reads (the system prompt, tools, skills, connectors and memory that every later request reads again), and the number of compactions;
- the plans that were approved, the size of the conversation at that moment, and the share of the requests that built them at effort `max`;
- the projects, and the five costliest sessions.

`--days <n>`, `--since <date>` and `--until <date>` choose the days, `--here` keeps to the sessions of this directory, `--config-dir <dir>` reads another account, and `--json` gives the numbers. The settings under [Working faster](#working-faster) are what this report measures: run it before a change and a week after.

How `ckit usage` counts:

- Claude Code writes one record for each block of an answer (thinking, text, each tool call), and every record repeats the token counts of the whole answer. `ckit usage` counts an answer once, by its id. Summed over the records the same day comes out about twice as large, which is how the token numbers of `/stats` read in Claude Code 2.1.335.
- The tokens of a request are its input, what it wrote to the cache, what it read from the cache, and its output. Nearly all of them are cache reads: every request reads the whole conversation again, so a long conversation costs more with each step.
- Dollars are the list prices of the API for each kind of token. A subscription is not billed by them. They put a cache read, a cache write and an output token on one scale, so that models, days and habits can be compared. A model that ckit's table has no price for is counted in tokens only and named in a note.
- Claude Code keeps, with a session, the tokens it counted itself for each model and what it priced them at. The "claude code" row applies ckit's prices to those same tokens: when the two sums differ by more than a little, a price in ckit's table is out of date. (Claude Code also prices web searches, which the table leaves out.) Claude Code's count does not cover every request of a session, so the row checks the prices and is not a second total.
- A plan counts as approved when the session left plan mode through the approval dialog. Its build is every request of the main thread from there to the next request in plan mode. A build that begins from a cleared context ("clear context" in the approval dialog) may not be followed: no transcript of one was at hand when this was written.
- A day is a day of this machine's clock. A report reaches back as far as Claude Code keeps transcripts: 30 days, unless `cleanupPeriodDays` in its settings says otherwise.

## herdr profile

For machines that run agents in [herdr](https://herdr.dev). The profile is optional. On a machine that has herdr, a session offers it once (and again after a week, until there is an answer); nothing is written before you agree in the permission prompt of `ckit herdr apply`, and `ckit herdr decline` ends the offers.

| Part            | For                              | What it sets                                                                                                                                                                                     |
| --------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Common rules    | every agent                      | Symbols as status indicators, agents sorted by priority, toasts through the system, the `catppuccin` theme without automatic switching                                                           |
| Rules per agent | `claude` and `agy` (Antigravity) | Sidebar rows: where the pane is, the session's title (for Antigravity the agent's name), and the reason it waits, in a color per kind. An agent without rules of its own keeps herdr's rows      |
| Wait labels     | Claude Code and Antigravity      | `❓ question`, `📋 plan approval`, `🔐 permission · <tool>` and `💬 MCP input` while a pane is blocked; `⏳ bg: 2 agent, 1 shell` or `⏰ 3 scheduled` while it idles with work in the background |
| Session restore | Claude Code                      | A resume command per pane, with which herdr reopens the Claude session of that pane when it starts again: the same conversation, on the account and at the effort it ran with                    |

```sh
ckit herdr                       # status: what herdr has now, next to the profile
ckit herdr apply                 # write the profile, turn the wait labels and session restore on
ckit herdr apply --colors ansi   # the same for a terminal without 24-bit color
ckit herdr off                   # put back what was there before
ckit herdr pane-colors 256       # programs in herdr panes use 256 colors; `truecolor` undoes it
```

What `apply` touches, and how `off` undoes it:

- **herdr's `config.toml`.** Only the keys of the profile change; comments and every other key keep their bytes. herdr drops a whole config it cannot read, so `herdr config check` runs on the new file before it replaces the old one, and a file that already has problems is left alone. A profile key that is set through a dotted key or an inline table is not rewritten: `apply` names the line and writes nothing. What each key held before is recorded first. `off` puts those values back, leaves a key you changed in between as it is and names it, and gives back the earlier file byte for byte when nothing else changed it since.
- **Claude Code.** The labels and the resume commands come from ckit's own hooks. They do nothing outside a herdr pane and nothing on a machine without the profile, never block a tool and print nothing into the session. Sessions that are already open keep the hooks they started with, so both work in sessions started after `apply`. `off` stops them; a resume command herdr already holds stays until Claude exits in that pane.
- **Antigravity.** A block named `ckit-herdr` in `~/.gemini/config/hooks.json` and a small `sh` script next to it, where that folder exists. `off` removes both unless you changed them. It needs an Antigravity CLI newer than 1.0.15: older ones fail on a pre-tool hook that returns no decision.

herdr reads the state of a pane off its screen. A question whose last line is cut off or wrapped, in a low or narrow pane, can look like an empty prompt to it, and the sidebar then shows the pane as idle or done while it waits for you. The hook checks what herdr reports two seconds after a question or a plan approval opens, and repeats the label for the state herdr shows, so the last sidebar row still says `❓ question`; the icon and the sorting remain herdr's. What herdr saw is kept for a bug report in `~/.local/state/claude-kit/herdr/misses/` (the last five).

Session restore. When its server starts again, after a reboot for example, herdr brings back its workspaces, tabs and panes with their directories, but a restored pane is an empty shell unless herdr was told how to resume the agent that ran in it. With the profile applied, ckit's hook tells it for every pane that runs Claude Code: `env CLAUDE_CONFIG_DIR=<dir> claude --resume <session> --effort <level>`, with the config directory when the session has one and the effort when the session names one. herdr (0.9.2 or newer) keeps the command with its layout and runs it in the restored pane, so you type `herdr` and every conversation is back on the account and at the effort it ran with; the model and plan mode of a conversation Claude Code restores itself. Each session then waits at its prompt: nothing continues by itself. `ckit herdr status` says for how many Claude panes herdr holds a command.

- Only a pane where Claude Code runs when herdr stops comes back. herdr forgets the command when Claude exits in the pane, so leave the sessions open when you shut the machine down. What ran at that moment is interrupted and does not come back: a turn in progress, background agents and shells, dev servers.
- The command follows the session: the hook reports it again at every prompt and at the end of every turn. A session that had neither since the profile was applied has no command yet. After `/effort`, the new level travels from the next prompt on; after `/clear`, the new conversation from its first prompt on.
- Only the config directory and the effort travel. Flags a session was started with, such as `--dangerously-skip-permissions`, and the flags of a shell alias do not, and a session at effort `auto` starts at the default of its account.
- A session on an account without ckit reports nothing, and neither do subagents and headless runs (`claude -p`). herdr's own Claude integration, where it is installed, resumes with the session id alone, without config directory or effort; when both report for a pane, herdr runs ckit's command.
- `resume_agents_on_restore = false` under `[session]` in herdr's `config.toml` switches the resuming of agents off in herdr itself, for every agent; ckit never writes that key.

Which machine: theme, sidebar rows and toasts are read from the config of the machine the herdr client runs on, the one you sit at, and labels and resume commands are reported where the agents run. With `herdr --remote`, apply the profile on both.

Colors. The profile uses 24-bit colors, and herdr tells every pane that it has them (`COLORTERM=truecolor`). A terminal without 24-bit color, such as Terminal.app before macOS 26, then shows panes without colors, most visibly over `herdr --remote`. `ckit herdr status`, run in a pane, prints a sample in 24-bit, 256 and 16 colors, so you see what the terminal can show. Best is a terminal that has 24-bit color (iTerm2, Ghostty, WezTerm, kitty). While the old one stays in use:

- `ckit herdr apply --colors ansi` on that machine: the `terminal` theme, which follows the terminal's own palette, and label rules with bold and dim instead of colors, because herdr takes a rule's color as hex only.
- `ckit herdr pane-colors 256` on the machine the agents run on: a marked block in `~/.zshenv` or `~/.bashrc` unsets `COLORTERM` inside herdr panes, so programs started there use 256 colors. Restart the agents that are running. That machine shows 256 colors locally as well; `ckit herdr pane-colors truecolor` removes the block.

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

`install.sh` wraps the local install for one or more `CLAUDE_CONFIG_DIR`s, adds the `Bash(ckit *)` permission and an "Opus Plan Mode" row for `/model` ([Model presets](#model-presets)) to `settings.json`, links `~/.local/bin/ckit` and can register the skills for Antigravity (`--antigravity`). On a machine that has herdr it points to the [herdr profile](#herdr-profile) and applies nothing of it. Running it again is safe: it changes only what is missing, and it leaves a `settings.json` it cannot read as it is.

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

| Platform                                                           | What works                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux with a systemd user manager                                  | Everything. Heavy jobs run in a memory-capped scope.                                                                                                                                                                                                                                                                                                                                                             |
| macOS, and Linux without systemd (containers, WSL without systemd) | Everything except the memory cap and the grant, which need cgroups. Heavy jobs queue across sessions, run at low priority, are measured, and are stopped when the machine runs short of memory (see below); `ckit serve`, `ckit guard release` and the cleanup at the end of a session work as they do on Linux; what a job leaves behind is killed (on macOS as far as it is still tied to the job, see below). |
| Windows                                                            | Use WSL2, which behaves like Linux. Native Windows is not supported: the memory guard needs `ps` and `nice`, package managers are started without a shell, and there is no `ckit.cmd`.                                                                                                                                                                                                                           |

bash or zsh makes no difference. Hooks are started as `node <file>` without a shell and the skills only call the `ckit` Node CLI; `install.sh` needs bash, which macOS and Linux have, and can be started from any shell. Because hooks start `node` directly, Node has to be on the PATH that Claude Code itself runs with: with nvm, fnm and the like, start Claude Code from a shell in which `node -v` works.

On a machine with little memory a guarded job waits (up to 10 minutes, then exit code 75) until what it needs is free above a floor of 2048 MB. What it needs is what the same command used in its last five successful runs in the project, plus a margin; before the first of them it is the default of its kind, or less where an older ckit measured less for the kind in the project, and with `memoryGuard.reserve: "base"` it is never less than that. The job starts with that much as its grant (`MemoryHigh` of its scope, next to the cap in `MemoryMax`) and is given more in steps while the machine has room, up to its cap. What running jobs have been granted and not used yet is not given to another job, and a job that has waited for a minute is served before the ones that came after it. Free swap counts as room, up to an eighth of the RAM (`memoryGuard.swapCredit`: `auto`, or a number of MB). When no running job would give back enough memory the wait ends after a minute (`memoryGuard.hopelessWaitSeconds`) and names the programs that hold the most. Lower `memoryGuard.floorMB` or `memoryGuard.budgets.<label>.reserve` in the config, or switch the guard off with `CLAUDE_KIT_MEMORY_GUARD=off`.

When memory runs out all the same, the guard stops a job before the machine stalls. A job that needs more than its grant while nothing is left to give is stopped after about 3 seconds (a test run) or 8 seconds (any other job). When almost nothing is available and swap is full, one job at a time is stopped: one that is held at its grant first, then the youngest test run, type-check or build, a dev server or a browser last. A test run, type-check or build that was stopped waits for memory and runs once more by itself (`memoryGuard.requeue`, 0 to 3 times); any other job ends with exit code 75 and a line that says why, as does a job that the kernel killed because the machine itself ran out of memory, or that `systemd-oomd` killed. A job that was stopped at its grant asks for more the next time, up to its cap: the stop counts as a run that used 512 MB more than that grant, so the job waits until it fits and is not stopped at the same point again. A test run that fails after it had to wait for memory runs once more as well, because such a wait makes test timeouts fire. The guard holds only its own jobs to anything: an editor, a browser or a dev server started by hand can still use up the machine. On Linux, swap is what gives it room, because the kernel moves idle programs there; with little or no free swap, jobs queue longer and are stopped sooner (`ckit doctor` says when swap is small). macOS sizes its swap by itself.

Without systemd there is no scope that lists a running job, so the runner of each job leaves a note of itself in the state directory; `ckit guard status`, `release` and the hooks read those notes. The memory-guard hook refuses nothing there (unguarded heavy commands, bare dev servers, kills of a shared server) unless `CLAUDE_KIT_MEMORY_GUARD=enforce` is set. A job is not held to a grant there and nothing caps it, but its runner still stops it when the machine runs short and it is the job to stop. On Linux that is decided by the readings above. macOS swaps as it sees fit, so low memory proves nothing there: the guard goes by the verdict the system itself gives (`kern.memorystatus_vm_pressure_level`), stops a job once that has been critical for three seconds, and starts none while it is.

On macOS a job is its process group plus what still hangs under its processes. An application therefore has to be started by the program inside its bundle (`…/Google Chrome.app/Contents/MacOS/Google Chrome`), not with `open`, which hands the start to the system: the application would not belong to the job. A leftover that started its own process group and whose parent has ended is no longer tied to the job and outlives it. `ckit guard status` lists the ones it knows by name (headless browsers, dev servers, test runners, bundlers); look at that list, then `ckit guard release --force` kills them. Sockets are read with `lsof` there, which costs a process each time, so a dev server or a headless browser is looked at for connections every five seconds. A request that came and went between two looks is not seen, and neither is CPU use without a cgroup: a server counts as used while something stays connected to it (a browser tab, a test run) or a session asked for it with `ckit serve ensure`. The memory of a job is there the sum of what `ps` reports for its processes, which counts shared pages once per process: a program of many processes, such as a browser, reads as a few times its real size, and its reserve is measured from that.

CI runs the tests on Linux and macOS. `npm run test:portable` runs them on Linux the way macOS runs them: without `/proc` and without systemd.

## Updating

A release is a new version number in `plugins/ckit/.claude-plugin/plugin.json`, which Claude Code compares with the installed one. [`plugins/ckit/CHANGELOG.md`](plugins/ckit/CHANGELOG.md) says what changed, with "Upgrade notes" where you have to do something.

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
- Sessions that are open during the update keep the copy they started with, which Claude Code removes only some days later; restart a session that stays open for long. Old and new sessions share the state, which is why a release keeps the previous format readable (see [Releasing](#releasing)).
- `~/.local/bin/ckit`, the link `install.sh` makes, always points at the checkout whatever version the plugin has. Inside a session the plugin's own `ckit` comes first on PATH.
- `ckit --version`, `ckit doctor` and `claude plugin list` show the version in use.

To move a config directory from a checkout to GitHub or back, run the two `claude plugin` commands under [Uninstalling](#uninstalling) and install from the other source. State and config stay.

## Uninstalling

First let ckit remove what it installed temporarily, while it still has the record: ask Claude to run `ckit installs remove --orphans` in a session, or run `ckit installs remove` in a terminal, where it covers every session. The record, and the copies of `package.json` and the lockfile that put a project back, live in the state directory. Then, in every config directory:

```sh
claude plugin uninstall ckit@ckit
claude plugin marketplace remove ckit
```

A model preset is undone with `ckit model off` in every config directory that has one, before the state directory is deleted: the values it puts back are recorded there. Without that, `model` and `advisorModel` stay as the preset set them. The same goes for the herdr profile: `ckit herdr off` puts herdr's `config.toml` back and removes the Antigravity hook block, and `ckit herdr pane-colors truecolor` removes the block from the shell startup file.

What `install.sh` added stays until you remove it: in each `settings.json`, `"Bash(ckit *)"` under `permissions.allow` and, under `env`, `GIT_OPTIONAL_LOCKS` and the three `ANTHROPIC_CUSTOM_MODEL_OPTION…` keys of the "Opus Plan Mode" row; the `~/.local/bin/ckit` link; and, with `--antigravity`, the entry in `~/.gemini/config/skills.json`. Delete `~/.local/state/claude-kit` for a clean slate, and `~/.config/claude-kit` if you do not want to keep your config, project notes and language policy.

## Where things live

Nothing is written inside your repositories.

| Data                                                                   | Location                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session baselines and manifests                                        | `~/.local/state/claude-kit/projects/<hash>/sessions/<session>/` (`CLAUDE_KIT_STATE_DIR`, `XDG_STATE_HOME`)                                                                                                                                                                                                                              |
| Memory-guard peaks                                                     | `~/.local/state/claude-kit/memory-guard/` (the last peak per kind of job) and `~/.local/state/claude-kit/projects/<hash>/memory-peaks.json` (the last five)                                                                                                                                                                             |
| Shared dev servers: record, output, who asked                          | `~/.local/state/claude-kit/serve/`; the record holds the program's name and a hash of the command, never the command itself                                                                                                                                                                                                             |
| Guard jobs running where there is no systemd                           | `~/.local/state/claude-kit/jobs/`: one note per job (kind, session, reserve, process ids), never the command                                                                                                                                                                                                                            |
| Temporary installs: tool folder and ledger                             | `~/.local/state/claude-kit/installs/`                                                                                                                                                                                                                                                                                                   |
| Newest ckit version that has used the state                            | `~/.local/state/claude-kit/version.json`                                                                                                                                                                                                                                                                                                |
| Model presets: the values `ckit model off` puts back                   | `~/.local/state/claude-kit/model-presets.json`; the preset itself is `model` and `advisorModel` in the config directory's `settings.json`                                                                                                                                                                                               |
| herdr profile: the answer, and what `ckit herdr off` puts back         | `~/.local/state/claude-kit/herdr.json`; the profile itself is in herdr's `config.toml` and, for Antigravity, `~/.gemini/config/hooks.json` with `hooks/ckit-herdr-labels.sh`                                                                                                                                                            |
| herdr profile: what herdr saw when it took a question for an idle pane | `~/.local/state/claude-kit/herdr/misses/` (the last five: the matched rule, the pane's height, the last 30 screen lines)                                                                                                                                                                                                                |
| Config for every project                                               | `~/.config/claude-kit/config.json`                                                                                                                                                                                                                                                                                                      |
| Config for every clone and worktree of a repository                    | `~/.config/claude-kit/repos/<repo-hash>.json` (`ckit config init --shared`)                                                                                                                                                                                                                                                             |
| Config for one checkout                                                | `~/.config/claude-kit/projects/<hash>.json` (`ckit config init --from angular\|next\|vite\|node`)                                                                                                                                                                                                                                       |
| Optional in-repo config                                                | `<repo>/.claude/claude-kit.json` (only if the project wants it tracked)                                                                                                                                                                                                                                                                 |
| Project map notes                                                      | `~/.config/claude-kit/projects/<hash>/map/` (`ckit map init`), `~/.config/claude-kit/repos/<repo-hash>/map/` with `--shared`, or `<repo>/.claude/project-map/` with `--into-project`, excluded through `.git/info/exclude`                                                                                                              |
| Session queue: one ticket per waiting or working session               | `~/.local/state/claude-kit/projects/<hash>/queue/tickets/`: process id, session ids, the names of the sessions it waited for, permission mode and times, and the paths of the files changed in its open turn; never a command or the content of a file                                                                                  |
| Session queue: who changed which part of a file two sessions share     | `~/.local/state/claude-kit/projects/<hash>/queue/ledger/`: per file its path, the session ids and a copy of the file from each time it passed from one session to the other; removed 14 days after the last change. `queue/stage.json` names the files a session staged with `ckit stage` and has not committed                         |
| Session queue: what a shell line changed beside another session        | `~/.local/state/claude-kit/projects/<hash>/queue/watch/`: size, time and hash of the changed files before the command, and copies of those the other session changed; gone when the command ends, or a day later when the call was refused before it ran. `queue/notes/` holds a line one session leaves for the other until it is read |
| Drafts of `ckit draft`                                                 | `~/.local/state/claude-kit/projects/<hash>/sessions/<session>/draft/`: the list of drafts, what each file held at the take, and the drafts themselves unless `--to` names another folder; gone after the put or the drop                                                                                                                |
| Whether the last message of a session asked for git                    | `~/.local/state/claude-kit/projects/<hash>/sessions/<session>/git-request.json`: the matched words, the time and the id of the message, never the message; a message typed mid-turn is read from the transcript                                                                                                                         |
| Cache clean: the lists of dry runs and the questions asked             | `~/.local/state/claude-kit/cache/plans/` and `cache/asked/`: per item its path, size and identity; gone after use, or after a day                                                                                                                                                                                                       |
| Language policy text                                                   | `~/.config/claude-kit/lang-policy.md` overrides the bundled `hooks/lang-policy.md`                                                                                                                                                                                                                                                      |
| Git policy text                                                        | `~/.config/claude-kit/git-policy.md` overrides the bundled `hooks/git-policy.md`                                                                                                                                                                                                                                                        |
| Speed policy texts                                                     | `~/.config/claude-kit/speed-policy.md` and `speed-policy-agent.md` override the bundled `hooks/speed-policy.md` and `hooks/speed-policy-agent.md`                                                                                                                                                                                       |

`<hash>` is the first 12 hex digits of the SHA-256 of the repository's real path, so it differs from one checkout to the next. `<repo-hash>` is the same in every clone and worktree: it is taken from the repository's name, which is the address of its `origin` remote without scheme, user and `.git` (`remote:example.com/team/app`, the same for SSH and HTTPS), or the path of its git directory when it has no remote. A root below the git top level, such as one package of a monorepo, adds its path to the name and has a file of its own. All four Claude config directories on one machine share these locations.

The config schema is `plugins/ckit/config/claude-kit.schema.json`; `plugins/ckit/config/examples/` has a starting point per adapter. Layers merge in this order: defaults → adapter defaults → `config.json` → `repos/<repo-hash>.json` → `projects/<hash>.json` → `<repo>/.claude/claude-kit.json` → `$CLAUDE_KIT_CONFIG` → environment variables. What every checkout of a repository needs goes into `repos/<repo-hash>.json`, and a second clone then works without a setup of its own; `projects/<hash>.json` holds only what differs in one checkout. `ckit config show` lists the files and which of them were read.

## CLI

`bin/ckit` is put on PATH by the SessionStart hook, so skills call it as `ckit …`. Outside a session use `node plugins/ckit/bin/ckit …` or the `~/.local/bin/ckit` link.

| Command                                                                                                                                          | What it does                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ckit verify [session] [--tests] [--build] [--files …] [--dry-run]`                                                                              | Session-scoped checks; `--dry-run` lists the adapter and commands per package                                                                                                              |
| `ckit reuse [session] [--like …] [--uses …] [--files …] [--all]`                                                                                 | Other sessions' uncommitted declarations                                                                                                                                                   |
| `ckit guard status \| run … \| release [--label <kind>]`                                                                                         | Memory guard                                                                                                                                                                               |
| `ckit serve ensure [--port <n>] (-- <command…> \| --shell '<command>') \| status \| stop [--force] \| log`                                       | The one dev server of a directory: start or reuse it, list, stop, read its output                                                                                                          |
| `ckit installs add [--project] <pkg…> --why "…" \| remove [<name>…] [--orphans] \| keep <name…> --why "…" \| list`                               | Temporary installs with the user's consent, their removal and the receipt                                                                                                                  |
| `ckit map [init [--shared \| --into-project [--track]]] \| refs`                                                                                 | Snapshot and reference notes; `--shared` keeps the notes for every clone of the repository                                                                                                 |
| `ckit policy '<command>' [--cwd dir] [--git readonly\|working-branches\|allow] [--requested] [--installs ask\|allow] [--mode <permission-mode>]` | Shows how the session-guard hook would judge a command, install rules included; `--requested` judges it as in a turn whose message asked for git                                           |
| `ckit model [status] \| use <opus-plan\|fable-plan> \| off [--config-dir <dir>]…`                                                                | Model presets: what is active and what keeps the advisor off, switch, put back                                                                                                             |
| `ckit herdr [status] \| apply [--colors truecolor\|ansi] \| off \| decline \| pane-colors [256\|truecolor]`                                      | herdr profile: what is in place, write it, put back what was there, stop the offers, colors of programs in panes                                                                           |
| `ckit queue [status] [--json] \| release [<session>]`                                                                                            | Session queue: who works in the directory and on which files, who waits and why; `release` takes a session out of the queue                                                                |
| `ckit stage [<file>…] [--dry-run] [--no-check] [--with-staged] \| --check`                                                                       | Stages what this session changed, of a file another session changed too only this session's part, and checks that the staged files stand alone; `--check` only checks what the index holds |
| `ckit draft take <file>… [--to <dir>] \| put [<file>…] [--dry-run] \| status \| drop [<file>…]`                                                  | A change in several steps: copies outside the working tree, put into the files in one go and merged with what changed since the take                                                       |
| `ckit cache [status] [--all] [--json] \| clean [--only <group,…>] [--older <days>] [--list] \| clean --plan <id>`                                | Caches and leftovers: sizes and what could go; `clean` lists what would be removed, `clean --plan` removes that list after you agreed                                                      |
| `ckit timing [session] [--last <n>] [--since <date>] [--until <date>] [--config-dir <dir>] [--json]`                                             | Where the time of a session went, from Claude Code's transcript; the range options add the sessions of the directory up                                                                    |
| `ckit usage [--days <n>] [--since <date>] [--until <date>] [--here] [--config-dir <dir>] [--json]`                                               | Where the tokens went, from Claude Code's transcripts: by day, model, effort and mode, agents, context and approved plans                                                                  |
| `ckit doctor`                                                                                                                                    | Root, hash, state and config dirs, the git mode and the protected branches, model preset, herdr profile, adapters per package, tool sources, session id                                    |
| `ckit config init [--shared] [--from adapter] [--project dir] \| show \| path [--shared]`                                                        | Config of one checkout, or with `--shared` of every clone and worktree of its repository; `--from` takes `angular`, `next`, `vite` or `node`                                               |

## Environment variables

| Variable                                                  | Effect                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `CLAUDE_KIT_ROOT`                                         | Project root (default: git top level of `CLAUDE_PROJECT_DIR` or the current directory) |
| `CLAUDE_KIT_STATE_DIR`, `CLAUDE_KIT_CONFIG_DIR`           | Override the state and config directories                                              |
| `CLAUDE_KIT_CONFIG`                                       | Extra config file layered last                                                         |
| `CLAUDE_KIT_GIT_POLICY=readonly\|working-branches\|allow` | Git write policy for this session                                                      |
| `CLAUDE_KIT_INSTALL_POLICY=ask\|allow`                    | Install rule for this session; `allow` switches the consent prompts off                |
| `CLAUDE_KIT_MEMORY_GUARD=off\|enforce`                    | Disable the memory guard, or refuse unguarded heavy commands even without systemd      |
| `CLAUDE_KIT_LANG_POLICY=off`                              | Do not inject the language policy                                                      |
| `CLAUDE_KIT_SPEED_POLICY=off`                             | Do not inject the speed policy and do not show its effort notes                        |
| `CLAUDE_KIT_SESSION_QUEUE=off`                            | This session neither waits for others in its directory nor holds a place               |
| `CLAUDE_KIT_ADAPTER=angular\|next\|vite\|node`            | Force an adapter                                                                       |
| `CLAUDE_KIT_TYPESCRIPT`                                   | Directory whose `node_modules/typescript` to use, or `off` to use none                 |
| `CLAUDE_KIT_NO_SYSTEMD=1`                                 | Behave as if no systemd user manager exists                                            |
| `CLAUDE_KIT_NO_PROCFS=1`                                  | Behave as if `/proc` does not exist, as on macOS (for tests)                           |

## Privacy

This repository holds the engine only: no project notes, spec maps, branch names, machine details or paths. Per-project material is generated on the user's machine at run time (`ckit map`, `ckit map init`, `ckit config init`) and stays outside the repository. `scripts/check-public.mjs` runs in `npm test` and CI and fails on internal names, personal paths, emails, tokens and tracked `.env` files. Names that are private themselves go into `.check-public.local` at the top of the repository, one per line; git ignores that file, so the names are checked on your machine and never published.

## Development

From the top of the repository:

```sh
npm ci              # TypeScript and Prettier for the tests, into ./node_modules
npm test            # node --test + check-public
npm run test:portable  # the same tests without /proc and systemd, as macOS runs them
npm run format      # prettier on the whole repository
claude plugin validate plugins/ckit  # plugin manifest
claude plugin validate .             # marketplace manifest
```

Plain Node ESM, no build step. Tests use temporary fixtures and never touch your real state or config directories. The development tools live at the top of the repository and not in `plugins/ckit`, so that installing the plugin never installs them; `test/package.test.mjs` fails when the plugin lists a package or gets a lockfile.

## Releasing

Write each change under `## [Unreleased]` in `plugins/ckit/CHANGELOG.md` when you make it. Then, from the top of the repository:

```sh
npm run release -- minor      # or patch, major, 1.2.3; --dry-run only prints
npm test && npm run format:check
claude plugin validate --strict plugins/ckit && claude plugin validate --strict .
```

`--strict` needs Claude Code 2.1.332 or newer: an older one does not know the `PreSkillShellCommand` hook event and reports it as a warning, which `--strict` counts as a failure.

`npm run release` writes the new number into `plugin.json` (the one Claude Code reads), `plugins/ckit/package.json` and the marketplace metadata, and turns the unreleased notes into a dated section; a test fails when those numbers disagree. Commit, push, and tag with `claude plugin tag plugins/ckit --push` (`ckit--v<version>`). Users only get what is pushed with a new version number: without one Claude Code keeps the copy it has.

Sessions on the old and on the new version run side by side on one machine and share the state directory, so a release keeps to these rules:

- Never rename the plugin, the marketplace or a skill, and never reuse a version number.
- Config keys and environment variables are only added. A renamed one is read under both names for one minor version.
- A CLI subcommand or flag that goes away keeps an alias for one minor version.
- State files keep their meaning. A new format stays readable by the previous minor version, and readers accept both shapes. A new value in an existing field, such as an install's `kind` or `manager`, which older copies reject, counts as a breaking change.
- Converting old state is a step in `MIGRATIONS` (`plugins/ckit/src/lib/upgrade.mjs`). The steps run at every session start, so each one finds the old shape itself, does nothing when it is absent, never deletes what it has not carried over, and fits the 10 second hook timeout.
- A change that makes a hook block or ask more than before goes under "Upgrade notes" in the changelog.

## License

MIT
