---
name: parallel-reuse
description: Find code that other running sessions or agents have written but not committed yet, and reuse it by import instead of writing a near-copy. Use before creating a function, class, component, hook, service, type or constant, and before changing the signature or behaviour of an exported symbol in a file with uncommitted changes.
argument-hint: '[--like <words>[, <words>]] [--uses <Name|Class.member>] [--files <paths>] [--all]'
allowed-tools: Bash(ckit reuse *)
---

# Parallel reuse

Run from anywhere inside the repository:

`ckit reuse ${CLAUDE_SESSION_ID} $ARGUMENTS`

Invoke the skill once per session, then run the command directly. Agents without a session id omit it and pass `--files <paths you changed>`.

For work in another clone or worktree of the repository, run the command there (`cd <clone> && ckit reuse …`): `ckit` reads the changes and the records of the checkout the shell stands in. Only a session whose shell still has a root set (`echo $CLAUDE_KIT_ROOT` prints a path) writes `CLAUDE_KIT_ROOT=<clone>` before `ckit`.

Scope: declarations in uncommitted source files (tests, stories and generated files excluded) whose code differs from HEAD, written by any session, agent or person. Committed code is not listed; for that, see `/ckit:project-map` and the project's own notes.

## When

- Before creating a function, class, component, hook, service, pipe, directive, type, interface, enum or constant: `--like <planned name or 2-4 words>`. Put all names planned for the task in one run, separated by commas.
- Before changing the signature or behaviour of an exported symbol in a file with uncommitted changes, yours included: `--uses <Name>` or `--uses <Class.member>`.
- After re-reading a file someone else changed: no arguments, to list what is in progress.

## Output

- The first line counts the changed files. `built-in reader: N file(s)` means the project has no TypeScript and ckit read them itself; `not read: N file(s)` names files it could not read. With files not read, "nothing to reuse" is not a finding: read those files yourself before writing new code.
- `+` new, `~` changed vs HEAD, then a one-line signature and its line. Read the declaration before deciding.
- Owner: `[a1b2c3d4 3h]` is the Claude session that wrote it and its last activity; `[unattributed]` is another agent or a manual edit; `[mine]`; `[shared: …]` means you and others.
- `[local]` means not exported; `[component file]`, `[routes file]`, `[page file]` and `[other feature]` mean it must move before you can import it.
- `--uses` lists uncommitted importers with their owners and counts committed importers.

## Decide

Import it, never copy it, only when all four hold:

1. Behaviour: same result for your cases, including empty or null input, units and rounding, time zones, errors and i18n keys.
2. Architecture: a feature never imports another feature. Code in a component, page or routes file, or needed by two or more features, must first move to a shared utility module (ask first); that is a change.
3. Performance: no heavy dependency pulled into your lazy chunk (import from utility, model or constants files, not from components or pages), and no extra HTTP call or subscription; reuse the existing service, store or hook instead.
4. Extensibility: generic enough; anything missing fits as an optional trailing parameter, an options object or a wider type, with existing callers unchanged.

Then:

- Fits as is: import it.
- Needs a change (export, move, optional parameter, wider type) in a file another session, agent or person changed: don't edit it. Ask the user, propose the smallest backward-compatible change (file, symbol, a 2-5 line diff), and wait.
- Doesn't fit: write your own and give the reason in one line.
- Before changing your own in-progress export, run `--uses`. If others import it, keep the change backward compatible or ask the user.
- Never refactor committed code to remove old duplicates; it is out of scope.

## Report

One line per reuse in your reply:

`Reuse: <Name> from <path>:<line> (<session id | unattributed>, uncommitted) — <as is | needs change: …>. That file must be committed with or before this work.`

Say nothing when the check finds nothing. `/ckit:verify-changes` repeats the check as a `reuse` warning.
