// Finds a command that would test against the dev server of another checkout of this repository:
// the same code base in another working tree, so the result says nothing about this one.
import os from 'node:os';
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
// `follow`: the checkout a line stands in is at home too, and is named as `from` when refused.
export function foreignServer(command, options = {}) {
  const { cwd, follow = false, listener = listenerOf, top = gitToplevel } = options;
  const home = top(cwd);
  for (const { text, dir } of requests(command, cwd, follow)) {
    const ports = localPorts(text);
    const mine = ports.length ? (dir === cwd ? home : top(dir)) : null;
    if (!mine) continue;
    for (const port of ports) {
      const served = listener(port)?.cwd;
      const theirs = served ? top(served) : null;
      if (theirs && theirs !== mine && theirs !== home && sameRepository(mine, theirs))
        return { port, dir: theirs, ...(mine !== home && { from: mine }) };
    }
  }
  return null;
}

// Where a plain `cd` with one written-out folder leads from `dir`; `dir` itself for any other.
function movedTo(argv, dir) {
  const [target, more] = argv.slice(1).filter((word) => !word.text.startsWith('-'));
  if (!target || more || target.dynamic || /[*?[\]{}]/.test(target.text)) return dir;
  return path.resolve(dir, target.text.replace(/^~(?=$|\/)/, os.homedir()));
}

// What the commands that could open a URL say, heredocs included, each with the folder its
// line stands in by then (`follow`); a line that cannot be parsed is read as a whole.
function requests(command, cwd, follow) {
  let commands;
  try {
    commands = parseShell(command);
  } catch {
    return [{ text: command, dir: cwd }];
  }
  let dir = cwd;
  const found = [];
  for (const cmd of commands) {
    const program = path.basename(programWord(cmd.argv));
    if (follow && program === 'cd' && cmd.argv[0].text === 'cd') dir = movedTo(cmd.argv, dir);
    if (TEXT_ONLY.has(program)) continue;
    found.push({ text: [...cmd.argv.map((word) => word.text), ...cmd.heredocs].join('\n'), dir });
  }
  return found;
}

const programWord = (argv) => argv.find((word) => !ASSIGNMENT.test(word.text))?.text ?? '';

// Two clones of one remote, or two worktrees of one repository.
export function sameRepository(a, b, read) {
  const mine = repositoryId(a, read);
  return Boolean(mine) && mine === repositoryId(b, read);
}
