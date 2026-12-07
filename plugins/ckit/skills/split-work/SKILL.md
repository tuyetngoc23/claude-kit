---
name: split-work
description: Build the parts of an approved plan with several agents side by side without giving up correctness. Covers what may be split, who owns which file, what a worker's brief must say, what workers may not run, and how the main session reviews and verifies the combined result once. Use when a plan has two or more parts in separate files that each take longer than about 15 minutes, before starting more than one agent that edits code, and when the user asks to work in parallel or to finish sooner.
allowed-tools: Bash(ckit reuse *)
---

# Split work

Agents working side by side save time only on parts that do not touch each other. Every part still gets the checks it would get alone: they run once, on the combined result, and you run them.

## When

Split when all three hold:

- The plan is approved and has two or more parts whose files do not overlap.
- Each part takes longer than about 15 minutes alone. Starting an agent and reviewing its result costs minutes.
- Everything that crosses between parts can be written down before the work starts: names, signatures, types, routes, translation keys.

Do the work yourself, in order, when it is:

- logic where a mistake costs money, access or data: payments, prices, permissions, authentication, migrations;
- a refactor or rename that runs through many files;
- debugging, or any work whose next step depends on the result of the last one;
- small, or two parts that need the same file.

## 1. Put the split in the plan

The user approves the split together with the plan, not afterwards. Write down:

- the parts, one line each, with what each delivers;
- the files of each part, those it edits and those it creates. No file belongs to two parts;
- the contract where parts meet: exact names, signatures and types, and which part writes each;
- what stays with you: shared files (barrels and index files, routing, translation files, `package.json` and lockfiles, global styles, configuration) and the wiring of the parts into them.

## 2. Record where you start

Before the first agent starts:

- `git status --porcelain`, and `ckit reuse --all` for what other sessions have in progress in the same files.
- `ckit queue`: when another session works in this directory, a worker's call on a file that session changed in its open turn waits until that turn is over. Keep such a file out of the parts, or build that part last.
- Whether the type-check and the tests of the areas you are about to change pass now, or where they already fail. A failure after the split is then not blamed on the wrong part.

## 3. Start the workers

- Agent type `ckit:worker`, one per part, at most 3 or 4, all in one message so that they run side by side.
- Never `isolation: "worktree"`: changes outside this checkout are not recorded for the session, and a new worktree has no `node_modules`. Never a fork either.
- A worker sees nothing of this conversation. Its brief says:
  - the goal, and the path of the plan file with the name of its part;
  - the files it may edit or create, and the files it must not touch;
  - the contract, word for word;
  - when the part is done;
  - what to return: files changed, what it ran and the result, what it did not check, where it left the brief, what it needs outside its files.

## 4. What a worker does not do

The agent `ckit:worker` carries these rules. Do not lift them in a brief.

- No heavy commands: test runners, builds, type-checks, a linter over the project, dev servers, `ckit verify`, `/ckit:verify-changes` (the list of `/ckit:memory-guard`). While the others are still writing, such a command reads half-written files, so neither a failure nor a pass means anything, and three of them at once can take the memory of the machine.
- No installs, no git writes, no change outside its files, no redesign of the contract.
- When the brief does not match what it finds, or a command is refused or asks for permission, it stops and reports.

Without a systemd user manager (macOS, WSL without systemd, containers) the memory guard refuses a heavy command only when `CLAUDE_KIT_MEMORY_GUARD=enforce` is set in the environment Claude Code started with. Nothing else stops a worker that breaks the rule there, and nothing caps its memory: say so in the plan, and start fewer workers.

## 5. While they work

- Wait for the completion notice of every worker. Until then do not edit a file you gave away and do not run tests or builds.
- Work on your own files meanwhile only where nothing depends on a result that is still coming.
- A worker that stopped on a mismatch: decide, then continue that same agent with the answer, or take the part back. Never start a second worker on the same files.

## 6. Review and verify the combined result

A worker's report says what it meant to do. Do all of this yourself:

1. `git status --porcelain` against step 2 and the briefs. Every changed file belongs to exactly one part; a changed file nobody was given is a finding.
2. Read the whole diff of every part against the plan, not the summary of it.
3. Check each seam: names, signatures and types match the contract on both sides. Then write the wiring you kept.
4. `ckit reuse --all` and `ckit reuse --like <names of the contract>`: two workers may have written the same helper. Plain `ckit reuse` cannot show that, because every worker runs in your session and its code counts as yours.
5. `ckit verify --tests --build` once, over everything (`/ckit:verify-changes`). Fix what it finds yourself, or send the exact failure back to the worker of that part.
6. A diff that reads well and a green verification do not prove behaviour. For a change that users see, or that is hard to undo, add an independent review (`/code-review`) and try it in the running application.

## Report

Tell the user: the parts and what each worker delivered, what the review found and what you changed after it, the result of the verification, and what is still not checked.
