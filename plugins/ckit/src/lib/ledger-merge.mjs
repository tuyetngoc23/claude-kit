// Three-way merges and git objects for files that two sessions share. Everything runs git on
// temporary files or on the object store: the working tree and the index are not touched here.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_MERGE_BYTES = 5 * 1024 * 1024;
const GIT_MS = 10_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
const EMPTY = Buffer.alloc(0);

// `out` is a Buffer; `status` is null when git did not run or did not answer in time.
export function gitBytes(root, args, { input } = {}) {
  const run = spawnSync('git', ['-C', root, ...args], {
    input,
    timeout: GIT_MS,
    maxBuffer: MAX_OUTPUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return { status: run.error ? null : run.status, out: run.stdout ?? EMPTY };
}

const text = (answer) => (answer.status === 0 ? answer.out.toString('utf8').trim() : null);

// The object the last commit holds for a file: its name, null when the commit has no such
// file, undefined when git gave no answer.
export function headBlob(root, rel) {
  const answer = gitBytes(root, ['rev-parse', '--verify', '--quiet', `HEAD:./${rel}`]);
  if (answer.status === null) return undefined;
  return text(answer) || null;
}

// The content of an object as it would be checked out at `rel` (line endings and filters
// applied), so that it can be compared and merged with files of the working tree.
export function blobContent(root, rel, blob) {
  if (!blob) return EMPTY;
  const answer = gitBytes(root, ['cat-file', '--filters', `--path=${rel}`, blob]);
  return answer.status === 0 ? answer.out : null;
}

// The name git gives the content of `file` when it is stored for `rel`; `write` stores it.
export function hashFile(root, rel, file, { write = false } = {}) {
  const args = ['hash-object', ...(write ? ['-w'] : []), `--path=${rel}`, '--', file];
  return text(gitBytes(root, args));
}

// What the index holds for a file: `{ mode, blob }`, or null for a file that is not in it.
export function indexEntry(root, rel) {
  const answer = gitBytes(root, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', rel]);
  if (answer.status !== 0) return null;
  const [record] = answer.out.toString('utf8').split('\0');
  const found = /^(\d+) ([0-9a-f]+) 0\t/.exec(record ?? '');
  return found ? { mode: found[1], blob: found[2] } : null;
}

// The same for many files with one question to git: a Map from path to `{ mode, blob }`, of the
// index or, with `head`, of the last commit. Null when git gave no answer.
export function entriesOf(root, rels, { head = false } = {}) {
  const found = new Map();
  if (!rels.length) return found;
  const ask = head ? ['ls-tree', '-z', 'HEAD', '--'] : ['ls-files', '-s', '-z', '--'];
  for (let at = 0; at < rels.length; at += 500) {
    const answer = gitBytes(root, ['--literal-pathspecs', ...ask, ...rels.slice(at, at + 500)]);
    // A repository without a commit has no tree to list: nothing is in it.
    if (answer.status !== 0 && !(head && answer.status === 128)) return null;
    if (answer.status !== 0) continue;
    for (const record of answer.out.toString('utf8').split('\0')) {
      const [, mode, blob, rel] = /^(\d+) (?:blob )?([0-9a-f]+)(?: 0)?\t(.+)$/s.exec(record) ?? [];
      if (rel) found.set(rel, { mode, blob });
    }
  }
  return found;
}

// Which of `rels` (files, or directories with all below them) git shows as changed or
// untracked: a Set, or null when git gave no answer.
export function dirtyAmong(root, rels) {
  const found = new Set();
  const status = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'];
  for (let at = 0; at < rels.length; at += 500) {
    const paths = rels.slice(at, at + 500);
    const answer = gitBytes(root, ['--literal-pathspecs', ...status, '--', ...paths]);
    if (answer.status !== 0) return null;
    for (const record of answer.out.toString('utf8').split('\0'))
      if (record.trim()) found.add(record.slice(3));
  }
  return found;
}

// The lines of `to` that `from` does not have, as [first, last] pairs of line numbers in `to`;
// where lines were only removed, the line before them. Null when git gave no answer.
export function changedRanges(from, to) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-diff-'));
  try {
    const files = ['from', 'to'].map((name) => path.join(dir, name));
    [from, to].forEach((content, index) => fs.writeFileSync(files[index], content));
    const args = ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U0', '--', ...files];
    const run = spawnSync('git', args, { timeout: GIT_MS, maxBuffer: MAX_OUTPUT });
    if (run.error || (run.status !== 0 && run.status !== 1)) return null;
    const hunks = run.stdout.toString('latin1').matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm);
    return [...hunks].map(([, start, count = '1']) => {
      const first = Math.max(Number(start), 1);
      return [first, first + Math.max(Number(count), 1) - 1];
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const binary = (content) => content.subarray(0, 8000).includes(0);

// Applies the change from `base` to `theirs` on top of `ours`; all three are Buffers. Returns
// `{ ok, content }`; `why` says what stood in the way, and `content` then carries the markers.
export function merge3(ours, base, theirs, { labels = null } = {}) {
  if (base.equals(theirs)) return { ok: true, content: ours };
  if (ours.equals(base)) return { ok: true, content: theirs };
  if ([ours, base, theirs].some((content) => content.length > MAX_MERGE_BYTES))
    return { ok: false, why: 'large' };
  if ([ours, base, theirs].some(binary)) return { ok: false, why: 'binary' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-merge-'));
  try {
    const files = ['ours', 'base', 'theirs'].map((name) => path.join(dir, name));
    [ours, base, theirs].forEach((content, index) => fs.writeFileSync(files[index], content));
    const named = (labels ?? []).flatMap((label) => ['-L', label]);
    const run = spawnSync('git', ['merge-file', '-p', ...named, ...files], {
      timeout: GIT_MS,
      maxBuffer: MAX_OUTPUT,
    });
    if (run.error || run.status === null || run.status < 0 || run.status > 127)
      return { ok: false, why: 'git' };
    if (run.status === 0) return { ok: true, content: run.stdout };
    return { ok: false, why: 'conflict', content: run.stdout, conflicts: run.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
