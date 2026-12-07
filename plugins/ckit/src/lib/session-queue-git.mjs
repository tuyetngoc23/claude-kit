// What git says about the files a session changed: are they committed, and is that commit on a
// remote. The session queue asks before it lets the next session start.
import { spawnSync } from 'node:child_process';
import { stillHolds } from './ledger.mjs';

const MAX_PATHS = 1000;
const MAX_BYTES = 128 * 1024;
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_COMMITS = 200;
// Pathspec settings from the environment would clash with the literal reading asked for below.
const PATHSPEC_ENV = [
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
];

// One command line holds only so much: a long list of paths is asked about in parts.
export function chunks(files, maxPaths = MAX_PATHS, maxBytes = MAX_BYTES) {
  const parts = [];
  let part = [];
  let bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file) + 1;
    if (part.length && (part.length >= maxPaths || bytes + size > maxBytes)) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(file);
    bytes += size;
  }
  if (part.length) parts.push(part);
  return parts;
}

// `status` is null when git gave no answer in time. Paths are taken literally: a file named
// `app/[id]/page.tsx` must not be read as a pattern.
export function gitLiteral(root, args, timeout) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const name of PATHSPEC_ENV) delete env[name];
  const run = spawnSync('git', ['-C', root, '--literal-pathspecs', ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: MAX_OUTPUT,
    env,
  });
  return { status: run.error ? null : run.status, out: run.stdout ?? '' };
}

const names = (out) => out.split('\0').filter((name) => name.trim());

// A ledger that cannot be read says nothing: the file then waits as it did without one.
function held(ledger, rel, sessions) {
  try {
    return ledger(rel, sessions) !== false;
  } catch {
    return true;
  }
}

// Which of `files` still wait for git: `uncommitted` in the working tree or the index, else
// `unpushed` in a commit no remote has. `unknown`: git was too slow. `error`: git failed.
export function pendingWork(
  root,
  files,
  { timeoutMs = 3000, run = gitLiteral, sessions = null, ledger = stillHolds } = {},
) {
  if (!files.length) return { state: 'clear' };
  const deadline = Date.now() + timeoutMs;
  const ask = (args) => {
    const left = deadline - Date.now();
    return left > 0 ? run(root, args, left) : { status: null, out: '' };
  };
  const failed = (answer) =>
    answer.status === null ? { state: 'unknown' } : { state: 'error', code: answer.status };
  const status = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--'];
  const dirty = [];
  for (const part of chunks(files)) {
    const answer = ask([...status, ...part]);
    if (answer.status !== 0) return failed(answer);
    dirty.push(...names(answer.out).map((record) => record.slice(3)));
  }
  // A file two sessions changed waits only while one of `sessions` has a part left in it:
  // `ledger(rel, sessions)` says so, and null for a file of one session.
  const mine = sessions ? dirty.filter((rel) => held(ledger, rel, sessions)) : dirty;
  if (mine.length) return { state: 'pending', kind: 'uncommitted', files: mine };
  const remotes = ask(['remote']);
  if (remotes.status !== 0) return failed(remotes);
  if (!remotes.out.trim()) return { state: 'clear' };
  const log = ['log', '--format=', '--name-only', '-z', `--max-count=${MAX_COMMITS}`, 'HEAD'];
  const unpushed = new Set();
  for (const part of chunks(files)) {
    const answer = ask([...log, '--not', '--remotes', '--', ...part]);
    if (answer.status !== 0) return failed(answer);
    for (const name of names(answer.out)) unpushed.add(name.trim());
  }
  return unpushed.size
    ? { state: 'pending', kind: 'unpushed', files: [...unpushed] }
    : { state: 'clear' };
}
