// Names the repository a checkout belongs to, so that every clone and worktree of it can share
// one config file and one set of project notes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonical, CONFIG_DIR, GIT_ROOT, gitToplevel, ROOT, shortHash, toPosix } from './root.mjs';

export const REPOS_DIR = path.join(CONFIG_DIR, 'repos');

// Hooks ask git for the repository only once somebody has made a shared config.
export const hasSharedConfig = () => fs.existsSync(REPOS_DIR);

const keys = new Map();

// `remote:<origin>` for clones of one remote, else `local:<git dir>` for worktrees of one repository.
export function repositoryId(dir, read = git) {
  const origin = read(dir, ['config', '--get', 'remote.origin.url']);
  if (origin) return `remote:${normalize(origin)}`;
  // No answer is not "no remote": falling back to the directory would name another repository.
  if (origin === undefined) return null;
  const store = read(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  // Git before 2.31 prints the flag and a relative path here, the same text in every repository.
  return store && path.isAbsolute(store) ? `local:${store}` : null;
}

// A root below the git top level is a package of its own; the path keeps the top's config off it.
export function repositoryKey(root = ROOT) {
  if (!keys.has(root)) keys.set(root, keyOf(root));
  return keys.get(root);
}

function keyOf(root) {
  const top = root === ROOT ? GIT_ROOT : gitToplevel(root);
  const id = top ? repositoryId(top) : null;
  if (!id) return null;
  const below = toPosix(path.relative(top, canonical(root)));
  return below ? `${id}#${below}` : id;
}

export function sharedConfigFile(root = ROOT) {
  const key = repositoryKey(root);
  return key ? path.join(REPOS_DIR, `${shortHash(key)}.json`) : null;
}

export function sharedMapDir(root = ROOT) {
  const key = repositoryKey(root);
  return key ? path.join(REPOS_DIR, shortHash(key), 'map') : null;
}

// `git@host:team/app.git` and `https://host/team/app` name one repository.
function normalize(url) {
  return url
    .replace(/^[a-z+]+:\/\/([^@/]*@)?/i, '')
    .replace(/^[^@/]*@/, '')
    .replace(':', '/')
    .replace(/(\.git)?\/*$/, '')
    .toLowerCase();
}

// Undefined when git did not answer, null when it had nothing to say.
function git(dir, args) {
  const run = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (run.status === null) return undefined;
  return run.status === 0 ? run.stdout.trim() : null;
}
