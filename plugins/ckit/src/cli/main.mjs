// `ckit` entry point: dispatches to one command module; unknown commands exit 2.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginVersion } from '../lib/version.mjs';

const COMMANDS = {
  verify:
    'Check what this session changed (comments, size, prettier, eslint, i18n, reuse, types; --tests, --build)',
  reuse: "List other sessions' uncommitted declarations to import instead of rewriting",
  guard: 'Run heavy jobs under a memory cap; status, release',
  serve: 'Start or reuse the one dev server of this directory; status, stop, log',
  installs:
    "Install what a task is missing with the user's consent, remove it afterwards; list, keep",
  cache:
    'Show what Claude Code and other agents keep on disk, remove leftovers nothing uses; clean',
  map: 'Print a live project snapshot; `map init` creates local reference notes',
  model: 'Switch model presets (which model plans, advises, implements): status, use, off',
  herdr:
    "Apply ckit's herdr profile (sidebar rows, wait labels, session restore): status, apply, off",
  queue: 'Show which sessions take turns in this directory and why one waits; release',
  stage: "Stage what this session changed, and of a shared file only this session's part; --check",
  draft: 'Make a change in several steps in copies, put it into the files in one go; take, put',
  leaks: 'List lines that look like secrets or private data in what a commit or a push would add',
  policy: 'Show how the session guard would judge a shell command',
  timing: 'Show where the time of a session went: model, tools, agents, waiting for you',
  usage: 'Show where the tokens went: by day, model, effort and mode, agents, context, plans',
  doctor: 'Show root, state dir, config layers, adapters and tool resolution',
  config: 'Create or show the per-project ckit config',
};

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    process.stdout.write(usage());
    return 0;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`ckit ${pluginVersion()}\n`);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    process.stderr.write(`ckit: unknown command "${command}"\n${usage()}`);
    return 2;
  }
  const module = await import(`./${command}.mjs`);
  const code = await module.run(rest);
  return typeof code === 'number' ? code : 0;
}

function usage() {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return `usage: ckit <command> [options]\n\n${Object.entries(COMMANDS)
    .map(([name, text]) => `  ${name.padEnd(width)}  ${text}`)
    .join('\n')}\n\nRun \`ckit <command> --help\` for options. Session id: ${
    process.env.CLAUDE_SESSION_ID ? 'from CLAUDE_SESSION_ID' : 'pass it as the first argument'
  }.\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
