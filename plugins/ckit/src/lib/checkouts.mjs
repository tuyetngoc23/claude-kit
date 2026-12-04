// Finds a command that would test against the dev server of another checkout of this repository:
// the same code base in another working tree, so the result says nothing about this one.
import path from 'node:path';
import { listenerOf, localPorts } from './net.mjs';
import { repositoryId } from './repository.mjs';
import { gitToplevel } from './root.mjs';
import { parseShell } from './shell.mjs';

// These read or print text: a URL among their arguments is searched for or written down, not opened.
const TEXT_ONLY = new Set([
  ...['echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'find', 'tee', 'diff', 'git'],
  ...['grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'awk', 'jq', 'cut', 'sort', 'uniq', 'tr'],
]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

// Null, or { port, dir }: the local port the command names and the checkout that serves it.
export function foreignServer(command, { cwd, listener = listenerOf, top = gitToplevel } = {}) {
  const ports = localPorts(requestText(command));
  if (!ports.length) return null;
  const mine = top(cwd);
  if (!mine) return null;
  for (const port of ports) {
    const served = listener(port)?.cwd;
    const theirs = served ? top(served) : null;
    if (theirs && theirs !== mine && sameRepository(mine, theirs)) return { port, dir: theirs };
  }
  return null;
}

// What the commands that could open a URL say, heredocs included; a line that cannot be parsed
// is read as a whole.
function requestText(command) {
  let commands;
  try {
    commands = parseShell(command);
  } catch {
    return command;
  }
  return commands
    .filter(({ argv }) => !TEXT_ONLY.has(path.basename(programWord(argv))))
    .flatMap((cmd) => [...cmd.argv.map((word) => word.text), ...cmd.heredocs])
    .join('\n');
}

const programWord = (argv) => argv.find((word) => !ASSIGNMENT.test(word.text))?.text ?? '';

// Two clones of one remote, or two worktrees of one repository.
export function sameRepository(a, b, read) {
  const mine = repositoryId(a, read);
  return Boolean(mine) && mine === repositoryId(b, read);
}
