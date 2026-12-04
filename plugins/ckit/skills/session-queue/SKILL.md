---
name: session-queue
description: Sessions that run on their own take turns in a directory. One works, the others wait until it is done and its work is committed and pushed. Use when a call comes back with a `session queue` message, when told that other sessions wait for this one, or when the user asks who holds the directory or why a session waits.
argument-hint: 'status [--json] | release [<session>]'
allowed-tools: Bash(ckit queue), Bash(ckit queue status *)
---

# Session queue

## The queue now

!`ckit queue status`

If the line above shows the command instead of its output, run `ckit queue`. If `ckit` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ckit" queue`.

## How it works

- A session queues when it runs on its own: in `acceptEdits`, `auto`, `bypassPermissions` or `dontAsk` mode, and in every headless run (`claude -p`). A session in `default` or `plan` mode neither waits nor holds a place.
- One queue per project directory; a worktree has its own. A session takes a place with its first call that is more than a lookup: an edit of a file in this checkout, or a shell line that is not read-only. Reading, searching, read-only git, and `git add`, `commit`, `push` and `fetch` never wait.
- Only the first session in the queue works. A later one waits inside the call itself, which costs no tokens.
- The first session leaves the queue when its turn is over and every file it changed since it took the directory is committed and on a remote (`sessionQueue.release: "pushed"`; with `"turn"` the end of the turn is enough), when its process is gone, or when the user runs `ckit queue release`.
- The queue only watches git. Whether you may commit is the git policy's decision: when the user's message asked for it, and never on a protected branch.

## When this session waits

- A call that comes back with `session queue: not this session's turn yet` was not refused. Make the same call again, at once, each time it comes back, however often: the wait can take hours, and every call waits up to `sessionQueue.waitMinutes` (45) and keeps the session's place. Do not end the turn to report that you wait, and do not make the change another way (another tool, a script, a subagent).
- You may read and search while you wait. Do not prepare edits from what you read now: the session ahead is still changing files.
- When the call goes through, you are told who was ahead and which files they changed. Read those files again before you edit them.
- Never run `ckit queue release` to get ahead. That is the user's decision: tell them what `ckit queue` shows and let them choose.

## When others wait for this session

- You are told once in a turn. Finish the work the user asked for; do not cut it short.
- The user's message asked for git: commit your files by name and push when the work is done, so the next session can start.
- It did not: do not commit on your own. End your reply with one line that names the files left uncommitted. The user then asks for the commit, does it, or runs `ckit queue release`.
- On a protected branch Claude never commits. Say so in that line.

## Commands

- `ckit queue` (`status`): who holds the directory, who waits and why; `--json` gives the same as data. It changes nothing.
- `ckit queue release [<session>]`: takes the first session out of the queue, or the one named by the start of its id or by its number. It is a permission prompt; where nobody can be asked it is refused, and the user runs `! ckit queue release`.

Report the queue in at most 5 lines.
