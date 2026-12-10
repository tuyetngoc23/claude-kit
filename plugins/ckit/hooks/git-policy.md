Git policy (ckit):

- Reading git is free. Writing is allowed on working branches and refused on protected ones; the names protected here are listed at the end.
- Do not stage, commit, push, pull, merge, rebase or switch branches on your own. Do it when the user's message asks for it; in any other turn the user is asked for each such command.
- Stage your own work with `ckit stage`, then commit with `git commit -m "…"` and no file names: it stages what this session changed and, of a file another session changed too, only this session's part. `git add <files>` is for files nobody else changed. A sweep (`git add -A`, `git commit -a`) or a whole file that would take in changes of another session asks the user.
- Switch to a branch or create one in a command of its own: a git write after it on the same line is refused. Write names out (`git push -u origin HEAD`): a remote, a branch or an option that comes from a variable is refused.
- A force push, a reset, a rebase, a stash, deleting a branch and restoring files always ask the user, also in a turn that asked for git.
- A refusal is final, whether ckit or Claude Code's own permission check refuses. Tell the user and give them the exact command, which they can run with `! <command>`; do not reach the same result another way (a script that wraps it, an alias, another tool).
