// Project root, state and config locations shared by every ckit hook and command.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HASH_LENGTH = 12;
const home = os.homedir();

export function canonical(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function gitToplevel(dir) {
  const run = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  const out = run.status === 0 ? String(run.stdout).trim() : '';
  return out ? canonical(out) : null;
}

// Hooks get CLAUDE_PROJECT_DIR and the Bash tool does not; the git top level makes both agree.
function detect(env, cwd) {
  if (env.CLAUDE_KIT_ROOT) {
    const root = canonical(env.CLAUDE_KIT_ROOT);
    return { root, gitRoot: gitToplevel(root) };
  }
  const start = env.CLAUDE_PROJECT_DIR || cwd;
  const gitRoot = gitToplevel(start);
  return { root: gitRoot || canonical(start), gitRoot };
}

export function resolveRoot({ cwd = process.cwd(), env = process.env } = {}) {
  return detect(env, cwd).root;
}

const detected = detect(process.env, process.cwd());
export const ROOT = detected.root;
export const GIT_ROOT = detected.gitRoot;
export const IN_GIT = GIT_ROOT === ROOT;

export const shortHash = (text) =>
  createHash('sha256').update(text).digest('hex').slice(0, HASH_LENGTH);

export const projectHash = (root = ROOT) => shortHash(canonical(root));

export const STATE_DIR =
  process.env.CLAUDE_KIT_STATE_DIR ||
  path.join(process.env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'claude-kit');
export const CONFIG_DIR =
  process.env.CLAUDE_KIT_CONFIG_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'claude-kit');
export const PROJECT_STATE_DIR = path.join(STATE_DIR, 'projects', projectHash());
export const SESSIONS_DIR = path.join(PROJECT_STATE_DIR, 'sessions');
// The session queue: who may change this directory now, and who waits for it.
export const QUEUE_DIR = path.join(PROJECT_STATE_DIR, 'queue');

export const projectConfigFile = (root = ROOT) =>
  path.join(CONFIG_DIR, 'projects', `${projectHash(root)}.json`);
export const projectConfigDir = (root = ROOT) =>
  path.join(CONFIG_DIR, 'projects', projectHash(root));

// The `root` marker lets `ckit doctor` and humans map a hash back to its project.
export function ensureProjectState() {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const marker = path.join(PROJECT_STATE_DIR, 'root');
  let current = null;
  try {
    current = fs.readFileSync(marker, 'utf8').trim();
  } catch {
    current = null;
  }
  if (current !== ROOT) fs.writeFileSync(marker, `${ROOT}\n`);
}

export function isUnderRoot(absolute, root = ROOT) {
  const rel = path.relative(root, absolute);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export const toPosix = (file) => file.split(path.sep).join('/');

// The closest package.json decides which toolchain (prettier, eslint, vitest…) owns a directory.
export function packageDirOf(dir, root = ROOT) {
  const stop = path.resolve(root);
  let current = path.resolve(dir);
  if (current !== stop && !isUnderRoot(current, stop)) return stop;
  for (;;) {
    if (fs.existsSync(path.join(current, 'package.json'))) return current;
    if (current === stop) return stop;
    current = path.dirname(current);
  }
}

export const nearestPackageDir = (file, root = ROOT) =>
  packageDirOf(path.dirname(path.resolve(root, file)), root);

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function packageJson(dir = ROOT) {
  return readJson(path.join(dir, 'package.json')) ?? {};
}

export function sessionIdFromEnv(env = process.env) {
  const id = env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || '';
  return /^[\w-]{8,64}$/.test(id) ? id : null;
}

export function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}
