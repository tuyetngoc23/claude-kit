// What git says about one directory right now. Every question is read-only, asked once and kept,
// and all of them share one time limit: the hook that asks has to answer within seconds.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shortBranch } from './git-branches.mjs';
import { canonical } from './root.mjs';

const CALL_MS = 1500;
const PATCH_MS = 3000;
const BUDGET_MS = 3000;
const MAX_OUTPUT = 32 * 1024 * 1024;
const CONFIG_KEYS =
  '^(push\\.(default|followtags|pushoption)|pull\\.rebase|rebase\\.(updaterefs|autostash)|merge\\.autostash|core\\.hookspath|commit\\.template|remote\\.pushdefault|remote\\..*\\.(push|mirror)|branch\\..*\\.(remote|pushremote|rebase))$';
// A patch as the leak check reads it: added lines only, every path spelled out as it is.
const PATCH = ['--no-color', '--no-ext-diff', '--no-textconv', '-U0'];
const DIFF = ['-c', 'core.quotepath=off', 'diff', ...PATCH];
const LOG = ['-c', 'core.quotepath=off', 'log', '-p', '--no-merges', ...PATCH];
const emailIn = (answer) => (answer.status === 0 ? /<([^<>]*)>/.exec(answer.out)?.[1] : null);
const BRANCH_FORMAT = [
  '%(refname)',
  '%(upstream)',
  '%(upstream:remotename)',
  '%(upstream:remoteref)',
  '%(worktreepath)',
].join('%00');
const NO_ANSWER = Object.freeze({ status: null, out: '' });
const NO_BRANCH = {
  exists: false,
  upstream: '',
  upstreamRemote: '',
  upstreamRef: '',
  worktree: '',
};

// `status` is null when git gave no answer: not installed, too slow, or too much output.
export function gitRead(dir, args, { timeout = CALL_MS } = {}) {
  const run = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: MAX_OUTPUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return { status: run.error ? null : run.status, out: run.stdout ?? '' };
}

// The last value git holds for a config key, or null. Keys are lower case, a branch or remote
// name inside one keeps its case.
export const setting = (facts, key) => facts.config().get(key)?.at(-1) ?? null;
export const isTrue = (value) => typeof value === 'string' && /^(true|yes|on|1)$/i.test(value);

export function gitFacts(
  dir,
  { read = gitRead, budgetMs = BUDGET_MS, clock = Date.now, files = fs } = {},
) {
  const started = clock();
  const memo = new Map();
  let timedOut = false;
  const ask = (args) => {
    const left = budgetMs - (clock() - started);
    const answer =
      left > 0 ? read(dir, args, { timeout: Math.min(CALL_MS, left) }) : { status: null, out: '' };
    if (answer.status === null) timedOut = true;
    return answer;
  };
  // For a patch, which may be large: no answer leaves that one check open and no other fact.
  const quiet = (args) => {
    const left = budgetMs - (clock() - started);
    return left > 0 ? read(dir, args, { timeout: Math.min(PATCH_MS, left) }) : NO_ANSWER;
  };
  // What a push to `remote` would bring there: `sources` without what the remote holds already.
  const beyond = (remote, sources) => [
    ...sources,
    '--not',
    remote ? `--remotes=${remote}` : '--remotes',
  ];
  const once = (key, make) => {
    if (!memo.has(key)) memo.set(key, make());
    return memo.get(key);
  };
  const lines = (answer) => (answer.status === 0 ? answer.out.split('\n').filter(Boolean) : []);
  const records = (answer) => (answer.status === 0 ? answer.out.split('\0').filter(Boolean) : null);
  const inGitDir = (name) => {
    const { gitDir } = facts.location();
    return gitDir ? path.join(gitDir, name) : null;
  };
  const readText = (name) => {
    try {
      return files.readFileSync(inGitDir(name), 'utf8').trim();
    } catch {
      return null;
    }
  };
  const present = (name) => Boolean(inGitDir(name)) && files.existsSync(inGitDir(name));

  const facts = {
    dir,
    // True once a question went unanswered: the answers after it are guesses on the safe side.
    get timedOut() {
      return timedOut;
    },

    // `top` is null outside a work tree; `gitDir` without `top` is a bare repository or the
    // inside of a `.git` directory, where a push still works.
    location: () =>
      once('location', () => {
        if (!isDirectory(files, dir)) return { exists: false, top: null, gitDir: null };
        const [top, gitDir] = lines(ask(['rev-parse', '--show-toplevel', '--absolute-git-dir']));
        if (top) return { exists: true, top: canonical(top), gitDir: gitDir ?? null };
        const [bare] = lines(ask(['rev-parse', '--absolute-git-dir']));
        return { exists: true, top: null, gitDir: bare ?? null };
      }),

    // `known` is false when git did not say whether HEAD is on a branch.
    head: () =>
      once('head', () => {
        const answer = ask(['symbolic-ref', '-q', 'HEAD']);
        const ref = answer.status === 0 ? answer.out.trim() : null;
        return {
          ref,
          branch: ref?.startsWith('refs/heads/') ? shortBranch(ref) : null,
          detached: answer.status === 1,
          known: answer.status === 0 || answer.status === 1,
        };
      }),

    // A repository without a commit yet.
    unborn: () => once('unborn', () => ask(['rev-parse', '--verify', '-q', 'HEAD']).status === 1),

    branch: (name) =>
      once(`branch:${name}`, () => {
        const ref = `refs/heads/${name}`;
        const row = lines(ask(['for-each-ref', `--format=${BRANCH_FORMAT}`, ref]))
          .map((line) => line.split('\0'))
          .find(([refname]) => refname === ref);
        if (!row) return NO_BRANCH;
        const [, upstream, upstreamRemote, upstreamRef, worktree] = row;
        return {
          exists: true,
          upstream: upstream ?? '',
          upstreamRemote: upstreamRemote ?? '',
          upstreamRef: upstreamRef ?? '',
          worktree: worktree ? canonical(worktree) : '',
        };
      }),

    config: () =>
      once('config', () => {
        const found = new Map();
        for (const record of records(ask(['config', '-z', '--get-regexp', CONFIG_KEYS])) ?? []) {
          const cut = record.indexOf('\n');
          const key = cut < 0 ? record : record.slice(0, cut);
          found.set(key, [...(found.get(key) ?? []), cut < 0 ? 'true' : record.slice(cut + 1)]);
        }
        return found;
      }),

    remotes: () => once('remotes', () => lines(ask(['remote']))),

    // The branch each remote calls its default, as `<remote>/HEAD` recorded it at clone time.
    remoteDefaults: () =>
      once('remoteDefaults', () => {
        const names = new Set();
        const format = '--format=%(refname)%00%(symref)';
        for (const line of lines(ask(['for-each-ref', format, 'refs/remotes']))) {
          const [ref, target] = line.split('\0');
          if (!target || !ref.endsWith('/HEAD')) continue;
          const prefix = ref.slice(0, -'HEAD'.length);
          if (target.startsWith(prefix)) names.add(target.slice(prefix.length));
        }
        return [...names];
      }),

    // What a short name stands for among the refs of this repository.
    kind: (name) =>
      once(`kind:${name}`, () => {
        const refs = [`refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`];
        const found = new Set(lines(ask(['for-each-ref', '--format=%(refname)', ...refs])));
        return { branch: found.has(refs[0]), tag: found.has(refs[1]), remote: found.has(refs[2]) };
      }),

    isCommit: (rev) =>
      once(`commit:${rev}`, () => {
        const args = ['rev-parse', '--verify', '-q', '--end-of-options', `${rev}^{commit}`];
        return ask(args).status === 0;
      }),

    // True when a remote-tracking ref already holds the commit, and when that cannot be told:
    // rewriting such a commit needs a force push afterwards.
    pushed: (rev) =>
      once(`pushed:${rev}`, () => {
        const answer = ask(['rev-list', '--max-count=1', rev, '--not', '--remotes']);
        return answer.status === 0 ? !answer.out.trim() : true;
      }),

    // An operation git is in the middle of; `rebaseBranch` is the branch being rebased.
    operation: () =>
      once('operation', () => {
        const name = readText('rebase-merge/head-name') ?? readText('rebase-apply/head-name');
        return {
          rebase: present('rebase-merge') || present('rebase-apply'),
          rebaseBranch: name?.startsWith('refs/heads/') ? shortBranch(name) : null,
          merge: present('MERGE_HEAD'),
          pick: present('CHERRY_PICK_HEAD'),
          revert: present('REVERT_HEAD'),
        };
      }),

    // The lists below hold paths from the top level, or are null when git did not answer.
    status: (pathspecs = [], untracked = 'all') => {
      const args = ['status', '--porcelain=v1', '-z', '--no-renames'];
      args.push(`--untracked-files=${untracked}`);
      if (pathspecs.length) args.push('--', ...pathspecs);
      const found = records(ask(args));
      return found && found.map((record) => ({ code: record.slice(0, 2), path: record.slice(3) }));
    },
    changedNames: (args) => records(ask(['diff', '--name-only', '-z', '--no-renames', ...args])),
    tracked: (pathspecs) => records(ask(['ls-files', '-z', '--full-name', '--', ...pathspecs])),

    exists: (file) => files.existsSync(path.resolve(dir, file)),

    // Milliseconds left of the time all questions share.
    remaining: () => budgetMs - (clock() - started),

    // Every remote with the URLs git would use, `insteadOf` applied; `push` marks a push URL.
    remoteUrls: () =>
      once('remoteUrls', () =>
        lines(ask(['remote', '-v']))
          .map((line) => /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line))
          .filter(Boolean)
          .map(([, name, url, use]) => ({ name, url, push: use === 'push' })),
      ),

    // The addresses a commit made now would carry; null where git has none to give.
    ident: () =>
      once('ident', () => ({
        author: emailIn(ask(['var', 'GIT_AUTHOR_IDENT'])) ?? null,
        committer: emailIn(ask(['var', 'GIT_COMMITTER_IDENT'])) ?? null,
      })),

    authorOf: (rev) =>
      once(`author:${rev}`, () => {
        const answer = ask(['log', '-1', '--format=%ae', '--end-of-options', rev]);
        return answer.status === 0 ? answer.out.trim() || null : null;
      }),

    // The addresses that are the user's own on this machine, in lower case.
    ownEmails: () =>
      once('ownEmails', () => {
        const found = [facts.ident().author, facts.ident().committer];
        for (const scope of [[], ['--global']]) {
          const answer = ask(['config', ...scope, '--get', 'user.email']);
          if (answer.status === 0) found.push(answer.out.trim());
        }
        return new Set(found.filter(Boolean).map((email) => email.toLowerCase()));
      }),

    // The directory that holds the hooks: for a linked work tree that of the main repository.
    commonDir: () =>
      once('commonDir', () => {
        const { gitDir } = facts.location();
        const shared = readText('commondir');
        return gitDir && shared ? path.resolve(gitDir, shared) : gitDir;
      }),

    // `ok` is false when git gave no patch: too large, too slow, or an argument it does not know.
    patch: (args) =>
      once(`patch:${args.join('\0')}`, () => {
        const answer = quiet([...DIFF, ...args]);
        return { ok: answer.status === 0, text: answer.out };
      }),

    // The newest `max` commits a push of `sources` would bring to `remote` (null: to any
    // remote); `more` when there are others. Null when git cannot list them.
    outgoing: (remote, sources, max) =>
      once(`outgoing:${remote}:${sources.join('\0')}`, () => {
        const format = '--format=%H%x00%an%x00%ae%x00%ce';
        const answer = ask(['log', `--max-count=${max + 1}`, format, ...beyond(remote, sources)]);
        if (answer.status !== 0) return null;
        const commits = lines(answer).map((row) => {
          const [sha, name, email, committer] = row.split('\0');
          return { sha, name, email, committer };
        });
        return { commits: commits.slice(0, max), more: commits.length > max };
      }),

    // The patches of those commits, each after a line in `format`; merges have none.
    outgoingPatch: (remote, sources, max, format) => {
      const answer = quiet([...LOG, `--max-count=${max}`, format, ...beyond(remote, sources)]);
      return { ok: answer.status === 0, text: answer.out };
    },
  };
  return facts;
}

function isDirectory(files, dir) {
  try {
    return files.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
