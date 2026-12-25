---
name: session-queue
description: Sessions that run on their own share a directory side by side, two at a time unless set otherwise, and wait only for each other's files; one more waits until one of them is done and its work is committed and pushed. Use when a call comes back with a `session queue` message, when told that another session works in this directory or that others wait for this one, before a change in several steps or a commit beside another session (`ckit draft`, `ckit stage`), or when the user asks who works in the directory or why a session waits.
argument-hint: 'status [--json] | release [<session>]'
allowed-tools: Bash(ckit queue), Bash(ckit queue status *)
---

# Session queue

## The queue now

!`ckit queue status`

If the line above shows the command instead of its output, run `ckit queue`. If `ckit` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ckit" queue`.

## How it works

- A session queues when it runs on its own: in `acceptEdits`, `auto`, `bypassPermissions` or `dontAsk` mode, and in every headless run (`claude -p`). A session in `default` or `plan` mode neither waits nor holds a place.
- One queue per project directory; a worktree has its own. A session takes a place with its first call that is more than a lookup: an edit of a file in this checkout, or a shell line that is not read-only. Reading, searching, read-only git, `git add`, `commit`, `push` and `fetch`, `ckit stage` and `ckit draft take` never wait. Neither does a git command that changes only the index (`git apply --cached`, `git restore --staged`, `git reset <paths>`, `git rm --cached`).
- The queue is about this checkout only. A shell line that does all of its work in another clone or worktree (`cd <that clone> && …`, `git -C <that clone> …`) takes no place here and never waits. Start such a line with the `cd`, written out or from a name set on the same line; a line that also names a path of this checkout counts as work here.
- With `policy.otherCheckouts: "clones"` the work of a session in another clone or worktree of the same repository is looked after there as it is here. An edit of a file in that clone, or a shell line that works in it, takes a place in the queue of that clone, waits for the files of the sessions at work there, and is recorded in its state. A session holds a place in every clone it works in, and a wait in one of them does not hold back its calls in the other. A message of the queue that names a directory is about the queue of that directory. Other repositories are not looked after.
- Up to `sessionQueue.sideBySide` sessions work at the same time (2 by default, at most 4; with 1 only the first one works). A call that changes a file waits only when another session changed that file in the turn it is in, and only until that turn is over. A command that changes the branch or the whole tree (`switch`, `pull`, `merge`, `rebase`, `reset`, `stash`, an install into the project) waits until this session is alone in the directory.
- A command the session guard asks the user about (a git write their message did not ask for, an install) is not held back first: the question comes at once and names whom the command would have waited for. With their yes it runs now, beside the other sessions. In a headless run nobody can answer, so it waits.
- A session beyond that number waits for a place. It gets one when a session at work leaves the queue: its turn is over and every file it changed is committed and on a remote (`sessionQueue.release: "pushed"`; with `"turn"` the end of the turn is enough), its process is gone, or the user runs `ckit queue release`.
- A wait happens inside the call itself and costs no tokens.
- The queue only watches git. Whether you may commit is the git policy's decision: when the user's message asked for it, and never on a protected branch.

## When a call waits

- `session queue: this call waits …: … Tell the user so now`: where a user watches, the first wait of a turn comes back after 20 seconds. Write the user one line in their language (whom this session waits for, why, and that `ckit queue release <session>` lets it pass), then make the same call again at once. From then on it waits as described below. In a herdr pane the label `⏳ queue · <session>` shows the same while the call waits.
- `a call of this session was stopped while it waited for …`: the user stopped a waiting call. It did not run. Say so when they ask why nothing happened, and make the call again when the request still needs it.
- A shell command that is held back and that the user wants to run at once is theirs to run: give them its exact line for `! <command>`. Do not wrap it in a script.
- A call that comes back with `session queue: not yet`, `no place in this directory yet` or `not this session's turn yet` was not refused. Make the same call again, at once, each time it comes back, however often: the wait can take hours, and every call waits up to `sessionQueue.waitMinutes` (45) and keeps the session's place. Do not end the turn to report that you wait, and do not make the change another way (another tool, a script, a subagent).
- While a call on one file waits, calls on other files go through. Do not prepare the edit of the file you wait for from what you read now: the other session is still changing it.
- A message that names a directory (`no place in <directory> yet`, `… waits to be alone in <directory>`) is about another clone this session works in. The call waits there; calls that work only where the session started go through, and so do calls in the clone while the wait is here.
- When the call goes through, you are told whom it waited for and which files changed. Read those files again before you edit them, and build on the other session's changes: do not undo them. The same holds when you are told that this call goes first because other sessions wait for this one.
- `this command needs the directory to itself, and … waits for the same`: do not repeat that call. Finish the turn without it and name the command in your reply as still to run.
- Never run `ckit queue release` to get ahead. That is the user's decision: tell them what `ckit queue` shows and let them choose.

## While another session works beside this one

You are told once in a turn. From then on:

- **A change in one step: edit directly.** One edit of a file, a new file, a deletion.
- **A change in several steps: use a draft.** Several edits of one file, or files that only work together (an export and its callers, a renamed symbol), are made in copies and put in at once, so that neither a dev server nor the other session works on half of the change:
  1. `ckit draft take <files> --to <a folder in your scratchpad>` prints where each draft lies.
  2. Edit the drafts, not the files.
  3. `ckit draft put` writes all of them into the working tree at once, or none.
- What `ckit draft put` answers:
  - `as drafted`: done.
  - `merged`: the file changed in other places since the take, and both changes are in it now. Read the file again before you build on it.
  - `nothing was put`: a file changed where your draft changes it too. The draft now holds the file as it is, with the rest of your changes applied and each such place marked with both versions. Read the draft again once, settle every marked place on top of the other change (keep what the other session did, fit yours to it), remove the marker lines and put again.
  - Stop and ask the user instead when the other change alters logic your work relies on, when the result would no longer match the plan or the request, when the answer says it is the second time for a file, and for a file that cannot be merged.
- **A script of yours changed a file of the other session.** You are told right after the command. If it was not meant to touch that work, tell the user; do not restore the file yourself.
- **A command of yours ran while a command of another session ran.** A file that changed while both ran, and that neither line names alone, is recorded for both sessions, and both are told. `ckit stage` leaves such a file out: name it in your reply, because the user decides who commits it (`git add <file>`).
- **A command of another session changed the branch or the whole tree with the user's yes.** You are told at your next call. Look at `git status` and read a file again before you edit it.
- **Commit with `ckit stage`**, when the user's message asked for git: `ckit stage`, then `git commit -m "…"` with no file names and no `-a`. It stages what this session changed and, of a file both sessions changed, only this session's part; the changes of the other session stay unstaged. Then it checks that the staged files stand on their own:
  - `[FAIL] staged types` or `staged imports`: the commit would need something that stays behind. Do not commit. Change your files so that they need nothing unstaged and stage again, or tell the user what is missing.
  - `[warn] staged types: not checked`: the compiler did not run, mostly because the memory guard had no room for it; the lines above say why. The imports were still looked up in the index. Commit when nothing failed, and say in your reply that the type-check of the staged files did not run; `ckit stage --check` runs it later.
  - `left out: <file>`: the changes of the two sessions touch there and cannot be told apart. The file goes in after the other session committed its part (run `ckit stage` again then), or the user commits both together. Say so; do not `git add` the file.
  - `not recorded for any session: <files>`: a script, a tool or the user changed them, and no hook saw it. `git add <files>` those that belong to your work, and leave the rest.
  - `git restore --staged -- <files>` undoes a stage.
- **`ckit verify` type-checks the other session's uncommitted files with yours.** `[FAIL] other sessions`: your change breaks a file of theirs. Keep what that file relies on, or tell the user what the other session has to change. `[warn] other sessions`: not yours to fix; mention it.
- **In another clone, run these commands there.** `ckit` works on the checkout the shell stands in: `cd <clone> && ckit stage`, then `cd <clone> && git commit -m "…"`; the same goes for `ckit verify`, `ckit reuse`, `ckit draft` and `ckit queue`. From a folder below the directory the session started in, and from outside every checkout, `ckit` works on that directory. Only a session whose shell still has a root set (`echo $CLAUDE_KIT_ROOT` prints a path: it started before `policy.otherCheckouts` was `"clones"`) writes `CLAUDE_KIT_ROOT=<clone>` before `ckit` for the clone.

## When others wait for this session

- You are told once in a turn. Finish the work the user asked for; do not cut it short.
- The user's message asked for git: commit (`ckit stage`, then `git commit -m "…"`) and push when the work is done, so the next session can start.
- It did not: do not commit on your own. End your reply with one line that names the files left uncommitted. The user then asks for the commit, does it, or runs `ckit queue release`.
- On a protected branch Claude never commits. Say so in that line.

## Commands

- `ckit queue` (`status`): who works in the directory and on which files, who waits for what and why; `--json` gives the same as data. It changes nothing. Inside a session it also lists the other directories in which that session works or waits.
- `ckit queue release [<session>]`: takes a session out of the queue: without a name the one session at work that is done, with a name the one named by its name, by the start of its id or by its number, as `ckit queue` prints them. It does not take out the session that asks while that one still waits for a place. A named session that is not in the queue of this directory is looked for in the queues of the other directories, and one this session waits for in another directory is taken out there; the answer names the directory. It is a permission prompt; where nobody can be asked it is refused, and the user runs `! ckit queue release`.
- `ckit stage [<file>…] [--dry-run]`, `ckit stage --check`, and `ckit draft take | put | status | drop`: see above; `--help` lists the options.

Report the queue in at most 5 lines.
