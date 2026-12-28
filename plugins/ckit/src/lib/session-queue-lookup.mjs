// Which shell lines only look. The session queue lets these run while a session waits for its
// turn, and a session that does nothing else never takes a place in the queue.
import path from 'node:path';
import { gitVerdict } from './git-reads.mjs';
import { onDisk } from './manifest.mjs';
import { evaluateCommand } from './policy.mjs';
import { canonical, ROOT } from './root.mjs';
import { nestedCheckout, ownPath } from './session-queue.mjs';
import { ckitReports, ckitWords, walkLine } from './session-queue-where.mjs';
import { readsOnly } from './timing.mjs';

export { ckitReports, ckitWords };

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
const WORKTREE_FLAG = /^(--worktree|-[a-zA-Z]*W[a-zA-Z]*)$/;
const RESET_FLAGS = new Set(['-q', '--quiet', '--', '--refresh', '--no-refresh']);

// `git reset` that takes files out of the index: with a mode, or with one word that may name a
// commit, it moves the branch or rewrites working files.
function resetsIndexOnly(rest) {
  if (rest.some((word) => word.startsWith('-') && !RESET_FLAGS.has(word))) return false;
  const words = rest.filter((word) => !word.startsWith('-'));
  return words.length !== 1 || words[0] === 'HEAD' || rest.includes('--');
}

// A git command that writes at most to the index and to the remote: no working file and no
// branch changes under a session that works here. It is how a commit is prepared and undone.
export function gitPasses(sub, rest = []) {
  if (GIT_PASSING.has(sub)) return true;
  const has = (...flags) => rest.some((word) => flags.includes(word));
  if (sub === 'apply') return has('--cached') && !has('--index', '--reject');
  if (sub === 'rm') return has('--cached');
  if (sub === 'reset') return resetsIndexOnly(rest);
  return (
    sub === 'restore' &&
    rest.some((word) => word === '--staged' || /^-[a-zA-Z]*S/.test(word)) &&
    !rest.some((word) => WORKTREE_FLAG.test(word))
  );
}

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
  return gitPasses(sub, rest) || gitVerdict(sub, rest) !== 'deny';
}

export function also(program, args) {
  if (program === 'git') return gitLooks(args);
  const words = ckitWords(program, args);
  return words ? ckitReports(words) : false;
}

// Output sent to a file outside this checkout changes nothing a session here works on. A target
// built from a variable could be anywhere, so it counts as inside; one behind a link is looked up.
export function outside(root) {
  return (target) => {
    if (target.dynamic || !path.isAbsolute(target.text)) return false;
    const rel = path.relative(root, canonical(onDisk(path.resolve(target.text))));
    return rel.startsWith('..') || path.isAbsolute(rel);
  };
}

export const shellLooks = (command, { root = ROOT } = {}) =>
  readsOnly(command, { also, outside: outside(root) });

const ALLOW = () => ({ decision: 'allow' });

// A line that does all of its work in another clone or a scratch folder. Two readers must agree:
// the walk over its commands, and the policy, which finds no file of this checkout it writes.
export function shellAway(command, { cwd = ROOT, also: looks = also } = {}) {
  const walked = walkLine(command, { cwd, also: looks });
  if (walked.why !== null) return false;
  // The policy cannot follow a `cd` into a folder held in a name: there the walk stands alone.
  if (walked.named) return true;
  try {
    const options = { cwd, dialect: 'bash', git: 'working-branches', gitRules: ALLOW };
    const found = evaluateCommand(command, { ...options, manifest: new Set() });
    return found.writes.every((rel) => nestedCheckout(rel));
  } catch {
    return false;
  }
}

// PowerShell has no list of commands that only read. There a line waits only for what the
// policy can see: a file it writes inside this checkout, or a git write other than the above.
export function powershellLooks(command, { cwd = ROOT } = {}) {
  let held = false;
  const gitRules = ({ sub, args }) => {
    held ||= !gitPasses(
      sub,
      args.map((word) => word.text),
    );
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
  if (tool === 'Bash') return shellLooks(input.command) || shellAway(input.command, { cwd });
  if (tool === 'PowerShell') return powershellLooks(input.command ?? '', { cwd });
  return true;
}
