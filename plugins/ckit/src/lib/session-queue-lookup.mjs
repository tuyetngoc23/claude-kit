// Which shell lines only look. The session queue lets these run while a session waits for its
// turn, and a session that does nothing else never takes a place in the queue.
import path from 'node:path';
import { gitVerdict } from './git-reads.mjs';
import { evaluateCommand } from './policy.mjs';
import { ROOT } from './root.mjs';
import { nestedCheckout, ownPath } from './session-queue.mjs';
import { readsOnly } from './timing.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const GIT_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
  '--attr-source',
]);
// These change no working file, and a commit and a push are how a session ends its turn in
// the queue: holding them back would keep it there.
export const GIT_PASSING = new Set(['add', 'commit', 'push', 'fetch']);

// The subcommand of a git call and the words after it; no subcommand for `git --version`.
export function gitWords(args) {
  let at = 0;
  for (; at < args.length; at++) {
    if (GIT_OPTIONS_WITH_VALUE.has(args[at])) at++;
    else if (!args[at].startsWith('-')) break;
  }
  return { sub: args[at], rest: args.slice(at + 1) };
}

export function gitLooks(args) {
  const { sub, rest } = gitWords(args);
  // `git --version` names no subcommand and changes nothing.
  if (sub === undefined) return true;
  return GIT_PASSING.has(sub) || gitVerdict(sub, rest) !== 'deny';
}

// A session that is unsure of its PATH runs ckit as `node <plugin>/bin/ckit`.
export function ckitWords(program, args) {
  if (program === 'ckit') return args;
  return program === 'node' && path.basename(args[0] ?? '') === 'ckit' ? args.slice(1) : null;
}

const also = (program, args) =>
  program === 'git'
    ? gitLooks(args)
    : ckitWords(program, args)?.find((arg) => !arg.startsWith('-')) === 'queue';

// Output sent to a file outside this checkout changes nothing a session here works on. A target
// built from a variable could be anywhere, so it counts as inside.
export function outside(root) {
  return (target) => {
    if (target.dynamic || !path.isAbsolute(target.text)) return false;
    const rel = path.relative(root, path.resolve(target.text));
    return rel.startsWith('..') || path.isAbsolute(rel);
  };
}

export const shellLooks = (command, { root = ROOT } = {}) =>
  readsOnly(command, { also, outside: outside(root) });

// PowerShell has no list of commands that only read. There a line waits only for what the
// policy can see: a file it writes inside this checkout, or a git write other than the above.
export function powershellLooks(command, { cwd = ROOT } = {}) {
  let held = false;
  const gitRules = ({ sub }) => {
    held ||= !GIT_PASSING.has(sub);
    return { decision: 'allow' };
  };
  try {
    const options = { cwd, dialect: 'powershell', git: 'working-branches', gitRules };
    const found = evaluateCommand(command, { ...options, manifest: new Set() });
    return !held && found.writes.every((rel) => nestedCheckout(rel));
  } catch {
    return true;
  }
}

// True for a call that never waits and takes no place in the queue.
export function looksOnly(tool, input = {}, { cwd = ROOT } = {}) {
  if (EDIT_TOOLS.has(tool)) return !ownPath(input.file_path ?? input.notebook_path, { cwd });
  if (tool === 'Bash') return shellLooks(input.command);
  if (tool === 'PowerShell') return powershellLooks(input.command ?? '', { cwd });
  return true;
}
