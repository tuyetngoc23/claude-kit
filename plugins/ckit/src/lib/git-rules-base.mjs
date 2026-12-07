// What every rule on a git write is built from: the tiers of a verdict, the names ckit reads
// as written, and the checks on words and on the files other sessions work on.
import path from 'node:path';

// `read` changes nothing, `run` waits for the user to ask for git, `ask` is put to the user every
// time, `deny` is refused. `taint` names what a later command on the same line cannot rely on.
const RANK = { read: 0, run: 1, ask: 2, deny: 3 };
export const READ = Object.freeze({ tier: 'read', reason: '' });
export const run = (extra = {}) => ({ tier: 'run', reason: '', ...extra });
export const ask = (reason, extra = {}) => ({ tier: 'ask', reason, ...extra });
export const deny = (reason, extra = {}) => ({ tier: 'deny', reason, ...extra });

export const SHOWN = 3;
// A name the shell hands to git as written: no glob, brace, tilde or `=command` can apply to it.
export const NAME = /^(?![-=~])[\p{L}\p{N}._/@%+,=#-]+$/u;
// The same for a commit, which may also be written as `HEAD~2`, `a..b` or `@{u}`.
export const REV = /^(?![-=~])(?:[\p{L}\p{N}._/@%+,=#^~-]|@\{-?[a-z0-9]+\})+$/iu;
// A remote may also be a URL or a path.
export const PLACE = /^(?![-=])[\p{L}\p{N}._/@%+,=#:~-]+$/u;
export const ANY = /^/;
export const TERMINAL = 'needs a terminal to answer its questions, and Claude has none';
export const NO_ANSWER =
  'git did not answer in time, so ckit cannot tell what this command would write. Run it again.';
export const DETACHED = 'HEAD is detached, so this would write to no branch.';
export const SHARED = 'which the sessions in this checkout share';

// The strictest verdict, the first one winning a tie; a taint is kept whichever verdict has it.
export function strictest(verdicts) {
  let worst = READ;
  let taint;
  for (const verdict of verdicts) {
    if (!verdict) continue;
    taint ??= verdict.taint;
    if (RANK[verdict.tier] > RANK[worst.tier]) worst = verdict;
  }
  return taint && !worst.taint ? { ...worst, taint } : worst;
}

export const locked = (ctx, name) =>
  typeof name === 'string' && name !== '' && ctx.isProtected(name);
export const has = (p, ...flags) => flags.some((flag) => p.flags.has(flag));
export const last = (p, name) => p.values.get(name)?.at(-1) ?? null;
export const paths = (entries) => entries && entries.map((entry) => entry.path);
export const heads = (ref) =>
  ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;

// Null when every word is a name ckit can read as written; else the refusal for the first other.
export function unreadable(sub, words, pattern = NAME) {
  const word = words.find((entry) => entry && (entry.dynamic || !pattern.test(entry.text)));
  if (!word) return null;
  return deny(
    word.dynamic
      ? `git ${sub} gets "${word.text}" from a variable or a command, so ckit cannot tell which branch, remote or commit it names. Write the name out; HEAD stands for the current branch.`
      : `git ${sub}: "${word.text}" is not a plain branch, remote or commit name.`,
  );
}

// What a pathspec may cover, erring towards more: the shell and git each expand wildcards in
// their own way, and ckit sees neither result. Null stands for everything.
function coverage(word, prefix) {
  const text = word.text;
  if (word.dynamic || /^[:/~]|[{}()\\!^]/.test(text)) return null;
  const joined = path.posix.normalize(path.posix.join(prefix, text)).replace(/\/+$/, '');
  if (joined === '.' || joined === '' || joined.startsWith('..')) return null;
  const body = joined
    .split(/(\*\*\/|\*|\?|\[[^\]]*\])/)
    .map((part, index) => {
      if (index % 2 === 0) return part.replace(/[.+^${}()|\\[\]]/g, '\\$&');
      if (part === '**/') return '(?:.*/)?';
      return part === '*' ? '.*' : '.';
    })
    .join('');
  return new RegExp(`^${body}(?:/.*)?$`, 'i');
}

// Which of `files` a command takes in, or null when that cannot be listed. `candidates` lists
// what the command can reach at all; `words` narrows that to its pathspecs.
function reach(ctx, files, candidates, words) {
  const listed = candidates();
  if (!listed) {
    ctx.notes.listing = true;
    return null;
  }
  const present = new Set(listed.map((file) => file.toLowerCase()));
  const patterns = words.map((word) => coverage(word, ctx.prefix));
  return files.filter(
    (file) =>
      present.has(file.toLowerCase()) &&
      (!patterns.length || patterns.some((pattern) => !pattern || pattern.test(file))),
  );
}

const unlisted = (what, whose) =>
  ask(
    `ckit could not list the files that ${what} would take in, so it cannot tell whether ${whose} are among them.`,
  );
const some = (files) =>
  `${files.slice(0, SHOWN).join(', ')}${files.length > SHOWN ? ` and ${files.length - SHOWN} more` : ''}`;
const short = (ids) => [...new Set(ids.map((id) => id.slice(0, 8)))].join(', ');

// Asks when a command would take in files that another active session works on.
export function shared(ctx, what, candidates, words = []) {
  const foreign = ctx.foreign();
  if (!foreign.length) return null;
  const taken = reach(ctx, foreign, candidates, words);
  if (!taken) return unlisted(what, 'files of another session');
  if (!taken.length) return null;
  return ask(
    `${what} would take in files that another active session is working on: ${some(taken)}. Name your own files instead.`,
  );
}

// Asks when a command would take a whole file that holds uncommitted changes of two sessions.
// `index`: it takes the index, where `ckit stage` may have put this session's part alone.
export function partly(ctx, what, candidates, words = [], { index = false } = {}) {
  const mixed = (ctx.mixed?.() ?? []).filter((entry) => !(index && entry.staged));
  if (!mixed.length) return null;
  const files = mixed.map((entry) => entry.file);
  const taken = reach(ctx, files, candidates, words);
  if (!taken) return unlisted(what, 'files with changes of two sessions');
  if (!taken.length) return null;
  const others = mixed
    .filter((entry) => taken.includes(entry.file))
    .flatMap((entry) => entry.others);
  return ask(
    `${what} would take in ${some(taken)} as a whole, with the uncommitted changes that session ${short(others)} made there beside this session's own. \`ckit stage\` stages only this session's part; then commit with \`git commit -m "…"\` and no file names.`,
  );
}

// Asks when a commit of the index would take in what another session staged for itself.
export function othersStage(ctx, candidates) {
  const stage = ctx.othersStage?.();
  if (!stage?.files.length) return null;
  const taken = reach(ctx, stage.files, candidates, []);
  if (!taken) return unlisted('git commit', 'files another session staged');
  if (!taken.length) return null;
  return ask(
    `git commit would take in what session ${short([stage.by])} staged with \`ckit stage\` and has not committed yet: ${some(taken)}. Let that session commit first, then run \`ckit stage\` again.`,
  );
}

// Asks when the files a command takes are named where ckit cannot read them.
export function unseenPaths(p, words) {
  if (has(p, 'pathspec-from-file'))
    return ask(
      `git ${p.sub} --pathspec-from-file takes its list of files from a file ckit does not read.`,
    );
  if (words.some((word) => word.dynamic))
    return ask(
      `git ${p.sub} gets a path from a variable or a command, so ckit cannot tell which files it takes.`,
    );
  return null;
}
