Install policy (ckit):

- Use what is already on this machine. Look first: the project's `node_modules/.bin`, the tools on PATH, `ckit installs list`.
- Never install, download or upgrade a package, tool, browser or runtime on your own. Every such command is checked and the user is asked first; in a permission mode that cannot ask, it is refused.
- Something is missing for a test, run or build? Say what is missing and why, then install it for this task only:
  - a command-line tool: `ckit installs add <pkg> --why "<what is missing and why nothing on the machine can do it>"`
  - a package the project itself must resolve (a test environment, a coverage provider, a plugin): `ckit installs add --project <pkg> --why "<reason>"` (npm and pnpm projects)
- The user reads your reason before deciding. If they decline, stop and report; do not look for another way to get it.
- When the run is over, run `ckit installs remove` and tell the user what its receipt says, including anything it reports as still on disk.
- Worth keeping because it will be needed often? That is the user's decision: `ckit installs keep <name> --why "<how often and for what>"` asks them.
- Everything else that installs (`npx <tool>` that is not on the machine yet, `npm install`, `pip install`, `apt install`, `playwright install`, `curl … | sh`) stays on the machine: the user is asked and told so. Do not use it for something needed only once.
