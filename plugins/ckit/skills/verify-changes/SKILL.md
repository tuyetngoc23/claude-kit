---
name: verify-changes
description: Verify only the changes this session made (comment rule, file size cap, Prettier, ESLint, translation key parity, reuse warning and a type-check; optionally related tests and a build through the project's adapter — Angular/Karma, Next.js or Vite with vitest or jest, plain tsc). Use before reporting any code task as done, or when asked to check or review your changes.
argument-hint: '[--tests] [--build] [--files <paths>] [--dry-run]'
allowed-tools: Bash(ckit verify *), Bash(ckit doctor)
---

# Verify changes

Run from anywhere inside the repository:

`ckit verify ${CLAUDE_SESSION_ID} $ARGUMENTS`

If `ckit` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/bin/ckit" verify ${CLAUDE_SESSION_ID} $ARGUMENTS`.

- First re-read your own diff: remove any UI, flow, parameter, field or wrapper that no spec or user request asks for, or that repeats one the code already has; the script doesn't catch those.
- Scope: files the session-guard hook recorded for this session, compared with the copy taken before this session first touched each file. Other sessions' edits are ignored.
- Default checks: comment rule (English only, max 2 lines, no commented-out code), file size (source files at or under the cap, 800 lines by default), Prettier, ESLint (when the package has a config), translation key parity, a reuse warning and a type-check through the adapter (Angular with templates; `tsc` for Next.js, Vite and Node packages). Monorepos are checked package by package.
- Add `--tests` after changing logic or tests (related tests only: Karma for Angular, `vitest related` or `jest --findRelatedTests` for Next.js and Vite); add `--build` after changing templates, routes, providers or build config (the build goes to a temp dir; `next build` writes the package's own `.next`).
- `--dry-run` prints the adapter per package and every command that would run, without running anything.
- Fix only `FAIL` findings on lines you changed. Mention `pre-existing` findings to the user; don't fix them unless asked.
- `size` FAIL: a file you created or pushed over the cap, or one over the cap that your edit made longer. Move the concern you touched to its own file; when the user chose to defer the split, name that decision next to the finding. `pre-existing` (over the cap, not longer): mention it, don't split.
- `[skip]` with a reason (no tsconfig, no test runner, prettier not installed) is not a failure; say in one line which checks were skipped. The project can change the rules in its ckit config (`ckit config init`, stored outside the repository).
- If it says nothing was recorded, rerun with `--files <paths you edited>`.
- Agents without a session record (other tools, scripts): always pass `--files <every file you changed or created>` plus `--tests`/`--build` as above. Files are then compared with HEAD, so findings can include other uncommitted work in them.
- `other sessions` appears when another session has uncommitted files in a package you changed: they are type-checked with yours. `FAIL`: an error in one of their files comes from your change (it is gone when your change is taken back). Keep what that file relies on, or tell the user what the other session has to change; do not edit their file. `warn`: an error there that your change does not explain, or a session that is still at work. Mention it; it is not yours to fix.
- `reuse` is a warning, never a failure: a new symbol of yours looks like another session's uncommitted one. Check it with `/ckit:parallel-reuse --like <name>`, then reuse it or tell the user in one line why not.
- The command re-runs itself under `/ckit:memory-guard` (memory cap when systemd is available, queue behind other sessions' jobs, leftover cleanup): give the Bash call a 10-minute timeout or run it in the background, and include the guard's summary line (peak, freed memory) in your report.
- Report the result to the user in at most 5 lines.
