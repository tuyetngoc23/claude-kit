// Which other clones of the session's repository a tool call may work in. A hook asks each one
// named here in a context of its own, so one too many costs a little time and one too few a guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitVerdict } from './git-reads.mjs';
import { repositoryId } from './repository.mjs';
import { canonical, gitToplevel, isUnderRoot } from './root.mjs';
import { also, gitWords } from './session-queue-lookup.mjs';
import { readsOnly } from './timing.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const LIMIT = 3;
// A line with more path-like pieces than this is data, and following all of them takes too long.
const MAX_PIECES = 400;
const MAX_BASES = 8;
const HOME_NAME = /\$\{HOME\}|\$HOME(?!\w)/g;
const PWD_NAME = /\$\{PWD\}|\$PWD(?!\w)/g;
const QUOTED = /"([^"\n]*)"|'([^'\n]*)'/g;
// What ends a path on a line: space, an operator, a pattern, and the `=`, `:` and `,` of a list.
const SPLIT = /[\s;|&<>(){},:=\\*?[\]`]+/;
// The word behind these names a folder, also when it holds no slash.
const TAKES_DIR = new Set(['cd', 'pushd', '-C']);

// A queue lets `git add` and `git commit` pass like a lookup; a guard has rules for them.
function looksAt(program, args) {
  if (program !== 'git') return also(program, args);
  const { sub, rest } = gitWords(args);
  return sub === undefined || gitVerdict(sub, rest) !== 'deny';
}

function isDir(file) {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

// The nearest folder at or above a path that holds a `.git`: a clone, a worktree or a submodule.
// The path itself need not exist. `seen` keeps the answers of one call.
function checkoutAbove(file, seen) {
  const walked = [];
  let found = null;
  for (let dir = file; ; dir = path.dirname(dir)) {
    if (seen.has(dir)) {
      found = seen.get(dir);
      break;
    }
    walked.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) {
      found = dir;
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  for (const dir of walked) seen.set(dir, found);
  return found;
}

function ofFile(input, cwd) {
  const file = input.file_path ?? input.notebook_path;
  if (typeof file !== 'string' || !file.trim()) return [];
  const found = checkoutAbove(path.resolve(cwd, file), new Map());
  return found ? [found] : [];
}

// Every checkout a path-like piece of the line lies in. A relative piece is read from the
// folder of the call and from each folder the line named before it, as after `cd .. && cd other`.
function ofLine(command, { cwd, home, forQueue }) {
  const text = String(command ?? '');
  if (readsOnly(text, { also: forQueue ? also : looksAt })) return [];
  const seen = new Map();
  const found = new Set();
  const bases = [cwd];
  let left = MAX_PIECES;
  const follow = (word, named) => {
    let piece = word.replace(/^~(?=\/|$)/, home);
    // A name the line fills in ends what can be read of the path.
    const name = piece.indexOf('$');
    if (name >= 0) piece = piece.slice(0, piece.lastIndexOf('/', name) + 1);
    if (!piece || piece === '.' || piece === '/') return;
    const absolute = path.isAbsolute(piece);
    if (!absolute && !named && piece !== '..' && !piece.includes('/')) return;
    if (left-- <= 0) return;
    for (const base of absolute ? [cwd] : [...bases]) {
      const file = path.resolve(base, piece);
      const dir = checkoutAbove(file, seen);
      if (dir) found.add(dir);
      if (bases.length < MAX_BASES && !bases.includes(file) && isDir(file)) bases.push(file);
    }
  };
  const own = checkoutAbove(cwd, seen);
  if (own) found.add(own);
  const plain = text.replace(HOME_NAME, home).replace(PWD_NAME, cwd);
  let last = '';
  for (const piece of plain.replace(/["']/g, '').split(SPLIT)) {
    follow(piece, TAKES_DIR.has(last));
    last = piece;
  }
  // A path with a space in it is one piece only inside its quotes.
  for (const quote of plain.matchAll(QUOTED)) follow(quote[1] ?? quote[2], false);
  return [...found];
}

// The other clones and worktrees of the repository of `root` that the call names, in its order.
// Not listed: `root`, its checkout `gitRoot`, a checkout below `root`. `forQueue`: see `ofLine`.
export function placesOf(tool, input = {}, options = {}) {
  const { root, gitRoot = root, cwd = root, home = os.homedir(), limit = LIMIT } = options;
  let dirs = [];
  if (EDIT_TOOLS.has(tool)) dirs = ofFile(input, cwd);
  else if (tool === 'Bash')
    dirs = ofLine(input.command, { cwd, home, forQueue: options.forQueue === true });
  const places = [];
  let mine;
  for (const dir of dirs) {
    const real = canonical(dir);
    if (real === root || real === gitRoot || isUnderRoot(real, root)) continue;
    const top = gitToplevel(real);
    if (!top || top === root || top === gitRoot || isUnderRoot(top, root)) continue;
    if (places.includes(top)) continue;
    mine ??= repositoryId(root) ?? '';
    if (!mine) return [];
    if (repositoryId(top) !== mine) continue;
    places.push(top);
    if (places.length >= limit) break;
  }
  return places;
}
