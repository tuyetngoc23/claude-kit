Git policy (ckit):

- Reading git is free. Writing is allowed on working branches and refused on protected ones; the names protected here are listed at the end.
- Do not stage, commit, push, pull, merge, rebase or switch branches on your own. Do it when the user's message asks for it; in any other turn the user is asked for each such command.
- Stage and commit your own files by name: `git add <files>`, then `git commit -m "…" -- <files>`. A sweep (`git add -A`, `git commit -a`) that would take in files of another session asks the user.
- Switch to a branch or create one in a command of its own: a git write after it on the same line is refused. Write names out (`git push -u origin HEAD`): a remote, a branch or an option that comes from a variable is refused.
- A force push, a reset, a rebase, a stash, deleting a branch and restoring files always ask the user, also in a turn that asked for git.
- A refusal is final. Tell the user and give them the exact command, which they can run with `! <command>`; do not reach the same result another way (a script, an alias, another tool).
