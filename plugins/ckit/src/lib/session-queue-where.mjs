// Whether a shell line does all of its work away from this checkout: in another clone, in a
// checkout below this one or in a scratch folder. The queue of this directory lets such a line run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DRAFT_PUT } from './draft-call.mjs';
import { AWAY, canonical, ROOT, rootInShell, SESSION_ROOT, shellFollows } from './root.mjs';
import { nestedCheckout } from './session-queue.mjs';
import { parseShell } from './shell.mjs';
import { commandHead, commandReads, writesFile } from './timing.mjs';

const HOME = os.homedir();
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const NAME_USE = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;
// Any use of a name, also `${NAME[@]}` and `${NAME:-x}`.
const NAME_ANY = /\$\{?[#!]?([A-Za-z_]\w*)/g;
const BLOCK = /^(if|while|until|for|select|case)$/;
const BLOCK_END = /^(fi|done|esac)$/;
// Behind these words a `cd` still runs in the shell of the line; behind the first three it
// runs without a condition as well.
const KEEPS_ORDER = /^(\{|command|builtin)$/;
const IN_SHELL = /^(\{|command|builtin|then|do|else|if|elif|while|until)$/;
// These change the directory, or run text, in a way this cannot follow.
const BLIND = /^(eval|source|\.|pushd|popd|exec|trap)$/;
const CANNOT_FAIL = /^(set|true|:|export)$/;
const DECLARES = new Set(['export', 'readonly', 'declare', 'local', 'typeset']);
const SETS_NAMES = new Set(['read', 'unset', 'getopts', 'mapfile', 'readarray', 'printf', 'let']);
// Programs that write only where their words say: the last word, or each of them.
const TO_LAST = new Set(['cp', 'ln', 'install']);
const TO_EACH = new Set(['mv', 'rm', 'rmdir', 'mkdir', 'touch', 'tee', 'truncate', 'unlink']);
const TARGET_FLAG = /^(-[a-zA-Z]*t|--target-directory)$/;
const GIT_VALUE = /^(-c|--namespace|--config-env|--super-prefix|--attr-source)$/;

// What the shell of a session holds from the start: the root ckit pinned there, or, in a shell
// that follows the checkout it stands in, the directory the session started in.
const shellNames = () => [
  ['HOME', HOME],
  [shellFollows() ? 'CLAUDE_KIT_SESSION_ROOT' : 'CLAUDE_KIT_ROOT', SESSION_ROOT],
  ['CLAUDE_PROJECT_DIR', process.env.CLAUDE_PROJECT_DIR || SESSION_ROOT],
];
const shellRoots = new Map();
// The root ckit takes in a shell that follows, for a line that stands in `dir`.
function shellRoot(dir) {
  if (!shellRoots.has(dir)) shellRoots.set(dir, rootInShell(SESSION_ROOT, dir));
  return shellRoots.get(dir);
}
const usesOf = (text) => [...text.matchAll(NAME_ANY)].map((use) => use[1]);

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function rootForms() {
  const rel = path.relative(canonical(HOME), ROOT);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [ROOT];
  return [ROOT, `~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`];
}
// A path of this checkout as a line may spell it, up to where the path ends.
const MENTION = new RegExp(
  `(?:${rootForms().map(escaped).join('|')})((?:/[^\\s'"\`;|&<>(){}$,:=\\\\]*)?)(?![\\w.-])`,
  'g',
);

// A session that is unsure of its PATH runs ckit as `node <plugin>/bin/ckit`.
export function ckitWords(program, args) {
  if (program === 'ckit') return args;
  return program === 'node' && path.basename(args[0] ?? '') === 'ckit' ? args.slice(1) : null;
}

// ckit commands that only report: its usage and version, the queue, the leaks, the state of the
// guard and the help of `verify`. Other commands do not all stop at `--help`.
export function ckitReports(words) {
  const [first, second] = words;
  if (first === undefined || /^(-h|--help|help|-v|--version)$/.test(first)) return true;
  if (words.find((word) => !word.startsWith('-')) === 'queue' || first === 'leaks') return true;
  const own = words.includes('--') ? words.slice(0, words.indexOf('--')) : words;
  if (first === 'verify') return own.includes('--help') || own.includes('-h');
  return first === 'guard' && second === 'status';
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// In this checkout, and not in a clone or worktree below it.
function inside(file) {
  const rel = path.relative(ROOT, canonical(file));
  return !(rel.startsWith('..') || path.isAbsolute(rel)) && !nestedCheckout(path.join(rel, 'x'));
}

// A folder above the checkout is not away from it: `rm -r repo/src` works from there.
function away(file) {
  const real = canonical(file);
  const up = path.relative(real, ROOT);
  return (up.startsWith('..') || path.isAbsolute(up)) && !inside(real);
}

const allAway = (dirs) => dirs !== null && dirs.every(away);
// Both sets of folders a line may stand in; null stands for anywhere.
const join = (one, two) => (one && two ? [...new Set([...one, ...two])] : null);

// The text of a word with the names of the line filled in, or null where it cannot be told.
// `known(name)` is the value of a name, or null.
function read(word, known) {
  let text = word.text;
  if (word.dynamic) {
    let unknown = false;
    text = text.replace(NAME_USE, (use, braced, bare) => {
      const value = known(braced ?? bare);
      unknown ||= value === null;
      return value ?? use;
    });
    if (unknown || /[$`]|^[<>]\(/.test(text)) return null;
  }
  if (word.quoted) return text.startsWith('~') ? null : text;
  if (/^~[^/]/.test(text) || /[*?[\]{}]/.test(text)) return null;
  return text.replace(/^~(?=$|\/)/, HOME);
}

// Every path a word may name: split where the shell splits it, and cut in front of a pattern.
// Null when a name in it is not known.
function pieces(word, known) {
  let unknown = false;
  const text = word.text.replace(NAME_USE, (use, braced, bare) => {
    const value = word.dynamic ? known(braced ?? bare) : use;
    unknown ||= value === null;
    return value ?? use;
  });
  if (unknown || (word.dynamic && /[$`]/.test(text))) return null;
  const parts = word.dynamic && !word.quoted ? text.split(/\s+/) : [text];
  return parts
    .flatMap((part) => (part.includes('=') ? [part, part.slice(part.indexOf('=') + 1)] : [part]))
    .map((part) => {
      const pattern = word.quoted ? -1 : part.search(/[*?[{]/);
      const plain = pattern < 0 ? part : part.slice(0, part.lastIndexOf('/', pattern) + 1);
      return word.quoted ? plain : plain.replace(/^~(?=$|\/)/, HOME);
    });
}

// What stands behind the `=` of a word like `NAME=value`.
const valueOf = (word, reader) =>
  reader({ ...word, text: word.text.slice(word.text.indexOf('=') + 1) });

// `why`: null when every command runs away from this checkout or only looks, else a word on why
// the line works here. `named`: a `cd` read its folder from a name. `also`: as for `readsOnly`.
export function walkLine(command, { cwd = ROOT, also } = {}) {
  let commands;
  try {
    commands = parseShell(String(command ?? ''));
  } catch {
    return { why: 'unreadable', named: false };
  }
  if (!commands.length) return { why: 'empty', named: false };
  const start = canonical(cwd);
  const line = {
    also,
    dirs: [start],
    seen: new Set([start]),
    vars: new Map(shellNames()),
    // Names whose value was made here, or from a path of this checkout: they may point into it.
    tainted: new Set(),
    // Where the line stands instead when a `cd` in a chain of `&&` did not run.
    alt: undefined,
    lost: false,
    loose: false,
    depth: 0,
    prevOp: null,
    // The command may be skipped: an earlier one of its chain of `&&` may have failed.
    skips: false,
    // Names set in such a chain: known inside it, unknown behind it.
    unsure: new Set(),
    blind: false,
    array: null,
    named: false,
    puts: 0,
  };
  for (const [at, cmd] of commands.entries()) {
    const why = step(cmd, line, commands[at + 1]);
    if (why) return { why, named: line.named };
  }
  // `ckit draft put` inside a string or a script still writes the drafts of the session here.
  const puts = String(command).match(new RegExp(DRAFT_PUT, 'g'))?.length ?? 0;
  return { why: puts > line.puts ? 'draft' : null, named: line.named };
}

export const whyHere = (command, options) => walkLine(command, options).why;
export const worksElsewhere = (command, options) => whyHere(command, options) === null;

// `line.dirs`: the folders the line may stand in at this command, or null when that is lost.
function step(cmd, line, next) {
  const top = !cmd.nested;
  const words = cmd.argv;
  const first = words[0];
  if (top && first && !first.quoted && BLOCK.test(first.text)) line.depth++;
  if (top && line.prevOp !== '&&') {
    if (line.alt !== undefined) line.dirs = join(line.dirs, line.alt);
    line.alt = undefined;
    for (const name of line.unsure) line.vars.set(name, null);
    line.unsure.clear();
  }
  // A command in a heredoc that expands is listed behind its line, and one behind a `cd` in
  // its own substitution runs where that led: where either runs is not known.
  const dirs = cmd.nested && line.blind ? null : line.dirs;
  const out = allAway(dirs);
  if (top) forget(words, line, out);
  const pwd = () => (line.dirs?.length === 1 ? line.dirs[0] : null);
  const reader = (word) =>
    read(word, (name) => (name === 'PWD' ? pwd() : (line.vars.get(name) ?? null)));
  const sent = redirectHere(cmd, dirs, out, reader, line);
  if (sent) return sent;
  // `NAME=(a b)` comes as two commands: the name with `(` behind it, then the elements.
  const elements = top && line.array !== null && cmd.op === ')' ? line.array : null;
  const last = words.at(-1)?.text ?? '';
  const arrayHead = top && cmd.op === '(' && /^[A-Za-z_]\w*\+?=$/.test(last);
  if (top) line.array = arrayHead ? last.replace(/\+?=$/, '') : null;
  const head = commandHead(words.map((word) => word.text));
  const before = words.slice(0, head.at);
  // In the shell of the line and under no condition but the chain of `&&` it stands in.
  const inLine =
    top &&
    line.depth === 0 &&
    !line.loose &&
    !/^(\|\||\||\|&)$/.test(line.prevOp ?? '') &&
    !/^(\||\|&|&)$/.test(cmd.op ?? '');
  const skipped = line.prevOp === '&&' && line.skips;
  const sure = inLine && !skipped;
  const tail = words.slice(head.at + 1);
  const known = (name) => (name === 'PWD' ? pwd() : (line.vars.get(name) ?? null));
  // `cd there || exit` goes on only from there.
  const orLeaves = cmd.op === '||' && /^(exit|return)$/.test(next?.argv[0]?.text ?? '');
  const ctx = { ...head, top, dirs, out, reader, known, sure, before, tail, orLeaves };
  // `export NAME=value` sets the name like an assignment of its own.
  const set = head.program === null ? words : DECLARES.has(head.program) ? tail : [];
  const named = set.filter((word) => ASSIGNMENT.test(word.text));
  if (top) assign(named, line, { reader: inLine && !arrayHead ? reader : null, out, skipped });
  let why = null;
  if (elements !== null) {
    // The elements run nothing; what they hold may be a path of this checkout.
    const whole = words.map((word) => word.text).join(' ');
    if (carries(whole, line) || (!out && /\$\(|`/.test(whole))) line.tainted.add(elements);
  } else if (head.program === 'cd') ctx.holds = changeDir(cmd, line, ctx);
  else if (head.program !== null && BLIND.test(head.program)) why = 'blind';
  else if (head.program !== null) why = runs(cmd, line, ctx);
  if (why) return why;
  if (cmd.heredocs.length && !out) line.blind = true;
  // What cannot fail: an assignment that runs nothing, a few builtins, a `cd` that is certain.
  const holds =
    head.program === null
      ? !words.some((word) => /\$\(|`/.test(word.text))
      : CANNOT_FAIL.test(head.program) || ctx.holds === true;
  if (top) settle(cmd, line, { elements: elements !== null, arrayHead, skipped, holds });
  return null;
}

const looks = (cmd, line) => commandReads(cmd, { also: line.also, outside: () => true });

// True for text that may carry a path of this checkout into a name.
const carries = (text, line) =>
  mentionsHere(text) || usesOf(text).some((name) => line.tainted.has(name));

// A name that a command sets in a way this does not read is unknown from there on.
function forget(words, line, out) {
  const texts = words.map((word) => word.text);
  const whole = texts.join(' ');
  const drop = (name, taint) => {
    line.vars.set(name, null);
    if (taint) line.tainted.add(name);
  };
  for (const text of texts) {
    const added = /^([A-Za-z_]\w*)\+=/.exec(text);
    if (added) drop(added[1], carries(text, line));
  }
  if (texts[0] === 'for' || texts[0] === 'select') drop(texts[1] ?? '', carries(whole, line));
  const { program, args } = commandHead(texts);
  if (!SETS_NAMES.has(program)) return;
  // What such a command reads here may be a path of this checkout.
  for (const arg of args) {
    const name = /^[A-Za-z_]\w*$/.exec(arg)?.[0];
    if (name) drop(name, !out || carries(whole, line));
  }
}

// Assignments. Without a `reader` the command may not run, so its names are unknown.
function assign(words, line, { reader, out, skipped }) {
  for (const word of words) {
    const added = word.text[word.text.indexOf('=') - 1] === '+';
    const value = reader && !added ? valueOf(word, reader) : null;
    const name = word.text.slice(0, word.text.indexOf('=') - (added ? 1 : 0));
    if (skipped) line.unsure.add(name);
    // A command substitution that ran here may have printed a path of this checkout.
    const madeHere = !out && /\$\(|`/.test(word.text);
    if (madeHere || carries(word.text, line)) line.tainted.add(name);
    else line.tainted.delete(name);
    line.vars.set(name, value !== null && !/\s/.test(value) ? value : null);
  }
}

// A redirect that writes into this checkout, or one of a command here whose target is not known.
function redirectHere(cmd, dirs, out, reader, line) {
  for (const redirect of cmd.redirects) {
    if (!writesFile(redirect)) continue;
    const to = reader(redirect.target);
    if (to === null && out && !carries(redirect.target.text, line)) continue;
    if (to === null || (!out && !path.isAbsolute(to))) return 'redirect';
    const at = path.isAbsolute(to) ? [to] : dirs.map((dir) => path.resolve(dir, to));
    if (at.some(inside)) return 'redirect';
  }
  return null;
}

function changeDir(cmd, line, { top, reader, sure, before, tail, orLeaves }) {
  // A `cd` in a substitution moves only the commands of that substitution.
  if (!top) {
    line.blind = true;
    return false;
  }
  const targets = tail.filter((word) => !/^(-L|-P|--)$/.test(word.text));
  let next = null;
  if (!targets.length) next = [HOME];
  else if (targets.length === 1 && !/^[-+]/.test(targets[0].text)) {
    line.named ||= targets[0].dynamic;
    const to = reader(targets[0]);
    // With CDPATH set, a plain name may lead to a folder elsewhere.
    const searched = process.env.CDPATH && to !== null && !/^(\/|\.{1,2}(\/|$))/.test(to);
    if (to !== null && path.isAbsolute(to)) next = [to];
    else if (to !== null && line.dirs && !searched)
      next = line.dirs.map((dir) => path.resolve(dir, to));
  }
  const reached = next && [...new Set(next.map(canonical))];
  const words = before.map((word) => word.text);
  const piped = /^(\||\|&)$/.test(line.prevOp ?? '') || /^(\||\|&|&)$/.test(cmd.op ?? '');
  const inShell = !piped && words.every((word) => ASSIGNMENT.test(word) || IN_SHELL.test(word));
  // Only a `cd` that runs for certain, into a folder that exists, leaves the folders before it.
  const certain =
    sure &&
    words.every((word) => ASSIGNMENT.test(word) || KEEPS_ORDER.test(word)) &&
    reached !== null &&
    next.every(isDir);
  if (inShell && (cmd.op === '&&' || orLeaves)) {
    // The rest of the chain runs only behind this `cd`; what follows the chain may not.
    if (!certain) line.alt = line.alt === undefined ? line.dirs : join(line.alt, line.dirs);
    line.dirs = reached;
  } else if (!certain || cmd.op === '||') line.dirs = join(line.dirs, reached);
  else line.dirs = reached;
  return certain;
}

// Any other command: a lookup runs anywhere, the rest must run away and name nothing in here.
function runs(cmd, line, ctx) {
  const { program, args, out, reader, before, tail } = ctx;
  const look = looks(cmd, line);
  if (program === 'git') {
    if (!look && !allAway(gitDirs(ctx))) return 'git';
  } else if (ckitWords(program, args)) {
    // ckit works on the root the line sets for it, else on the one pinned in the shell of the
    // session, else, in a shell that follows, on the checkout of the folder the line stands in.
    const [sub = '', action] = ckitWords(program, args).filter((word) => !word.startsWith('-'));
    const set = before.find((word) => /^CLAUDE_KIT_ROOT=/.test(word.text));
    const named = set || line.vars.has('CLAUDE_KIT_ROOT');
    const roots = named
      ? [set ? valueOf(set, reader) : ctx.known('CLAUDE_KIT_ROOT')]
      : (ctx.dirs ?? [null]).map((dir) => dir && shellRoot(dir));
    const pinned = roots.every((root) => root !== null && path.isAbsolute(root) && away(root));
    const put = sub === 'draft' && action === 'put';
    if (put) line.puts++;
    // A pinned shell keeps the rule it had: such a line counts here unless it also stands away.
    const gone = /^(guard|serve)$/.test(sub) ? out : pinned && (out || AWAY || shellFollows());
    if ((!look || put) && !gone) return 'ckit';
  } else if (!look && !out && !writesAway(program, tail, reader)) return 'here';
  return !look && out && namesHere(cmd, line, ctx) ? 'names a path here' : null;
}

// Where a git call works: `-C` moves it, and a git dir or work tree it names may be anywhere.
function gitDirs({ dirs, reader, before, tail }) {
  if (before.some((word) => /^GIT_(DIR|WORK_TREE)=/.test(word.text))) return null;
  let at = dirs;
  for (let i = 0; i < tail.length; i++) {
    const { text } = tail[i];
    if (text === '-C') {
      const to = tail[++i] ? reader(tail[i]) : null;
      if (to === null) at = null;
      else at = path.isAbsolute(to) ? [to] : at && at.map((dir) => path.resolve(dir, to));
    } else if (/^--(git-dir|work-tree)/.test(text)) return null;
    else if (GIT_VALUE.test(text)) i++;
    else if (!text.startsWith('-')) break;
  }
  return at;
}

// A program that writes only where its words say, each of those a place away from here.
function writesAway(program, tail, reader) {
  if (!TO_LAST.has(program) && !TO_EACH.has(program)) return false;
  if (tail.some((word) => !word.dynamic && /^-.*=/.test(word.text))) return false;
  const named = tail.filter((word) => word.dynamic || !word.text.startsWith('-'));
  const last = TO_LAST.has(program) && !tail.some((word) => TARGET_FLAG.test(word.text));
  const written = last ? named.slice(-1) : named;
  return (
    named.length > 0 &&
    written.every((word) => {
      const to = reader(word);
      return to !== null && path.isAbsolute(to) && away(to);
    })
  );
}

const mentionsHere = (text) =>
  [...text.matchAll(MENTION)].some(
    (found) => !nestedCheckout(path.join(found[1].replace(/^\/+/, ''), 'x')),
  );

// A command that is no lookup and names a path of this checkout works on it from anywhere.
function namesHere(cmd, line, { dirs, known }) {
  for (const word of cmd.argv) {
    if (word.dynamic && usesOf(word.text).some((name) => line.tainted.has(name))) return true;
    for (const to of pieces(word, known) ?? []) {
      if (!(to.includes('/') || to === '..')) continue;
      const at = path.isAbsolute(to) ? [to] : dirs.map((dir) => path.resolve(dir, to));
      if (at.some(inside)) return true;
    }
  }
  return [...cmd.argv.map((word) => word.text), ...cmd.heredocs].some(mentionsHere);
}

// What a command at the top of the line leaves behind for the ones after it.
function settle(cmd, line, { elements, arrayHead, skipped, holds }) {
  if (line.dirs === null) line.lost = true;
  else line.dirs.forEach((dir) => line.seen.add(dir));
  // Behind a subshell, a function or a `case` pattern the line may stand where it ever stood.
  if ((cmd.op === '(' && !arrayHead) || (cmd.op === ')' && !elements)) {
    line.loose = true;
    line.dirs = line.lost ? null : [...line.seen];
  }
  const first = cmd.argv[0];
  if (first && BLOCK_END.test(first.text)) line.depth = Math.max(0, line.depth - 1);
  line.skips = cmd.op === '&&' && (skipped || !holds);
  line.prevOp = cmd.op ?? null;
}
