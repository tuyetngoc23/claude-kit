# Development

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

CI runs the tests on Linux and macOS. `npm run test:portable` runs them on Linux the way macOS runs them: without `/proc` and without systemd.

## Privacy

This repository holds the engine only: no project notes, spec maps, branch names, machine details or paths. Per-project material is generated on the user's machine at run time (`ckit map`, `ckit map init`, `ckit config init`) and stays outside the repository. `scripts/check-public.mjs` runs in `npm test` and CI and fails on internal names, personal paths, emails, tokens and tracked `.env` files. Names that are private themselves go into `.check-public.local` at the top of the repository, one per line; git ignores that file, so the names are checked on your machine and never published.

## Releasing

Write each change under `## [Unreleased]` in `plugins/ckit/CHANGELOG.md` when you make it. Then, from the top of the repository:

```sh
npm run release -- minor      # or patch, major, 1.2.3; --dry-run only prints
npm test && npm run format:check
claude plugin validate --strict plugins/ckit && claude plugin validate --strict .
```

`--strict` needs Claude Code 2.1.335 or newer: an older one does not know the `Interrupt` hook event, and one before 2.1.332 not `PreSkillShellCommand` either. It reports such an event as a warning, which `--strict` counts as a failure.

`npm run release` writes the new number into `plugin.json` (the one Claude Code reads), `plugins/ckit/package.json` and the marketplace metadata, and turns the unreleased notes into a dated section; a test fails when those numbers disagree. Commit, push, and tag with `claude plugin tag plugins/ckit --push` (`ckit--v<version>`). Users only get what is pushed with a new version number: without one Claude Code keeps the copy it has.

Sessions on the old and on the new version run side by side on one machine and share the state directory, so a release keeps to these rules:

- Never rename the plugin, the marketplace or a skill, and never reuse a version number.
- Config keys and environment variables are only added. A renamed one is read under both names for one minor version.
- A CLI subcommand or flag that goes away keeps an alias for one minor version.
- State files keep their meaning. A new format stays readable by the previous minor version, and readers accept both shapes. A new value in an existing field, such as an install's `kind` or `manager`, which older copies reject, counts as a breaking change.
- Converting old state is a step in `MIGRATIONS` (`plugins/ckit/src/lib/upgrade.mjs`). The steps run at every session start, so each one finds the old shape itself, does nothing when it is absent, never deletes what it has not carried over, and fits the 10 second hook timeout.
- A change that makes a hook block or ask more than before goes under "Upgrade notes" in the changelog.
