// One dev server per working directory, shared by every session that works there: which directory
// a server belongs to, the record of each server ckit started, and who used it last.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { portFromCommand } from './net.mjs';
import { packageScripts } from './policy.mjs';
import { canonical, gitToplevel, packageDirOf, STATE_DIR } from './root.mjs';
import { isAlive, startTicks } from './scope.mjs';
import { parseShell } from './shell.mjs';

export const SERVE_DIR = path.join(STATE_DIR, 'serve');
// A guard scope is tagged with eight characters of a session id; no real id starts like this one.
export const SHARED_SESSION = 'shared-server';
const TOOLS =
  'next|nuxt|astro|remix|vite|ng|storybook|start-storybook|webpack-dev-server|webpack|rspack|parcel|react-scripts';
const PROGRAM = new RegExp(
  `(?<![\\w-])(${TOOLS})(?![\\w-])(?:\\s+(dev|start|serve|preview|s)(?![\\w-]))?`,
);
const FRAMEWORKS = new Set(['next', 'nuxt', 'astro', 'remix']);
const SETUP = new Set(['export', 'source', '.', 'set', 'unset', 'nvm', 'fnm', 'volta', 'corepack']);
const SCRIPT_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const LOCK_GRACE_MS = 5000;
const LOCK_POLL_MS = 200;
const GUARD_ENV = ['CLAUDE_KIT_GUARD_UNIT', 'CLAUDE_KIT_GUARD_CHAIN', 'CLAUDE_KIT_GUARD_LABEL'];
const SESSION_ENV = ['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'];

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

// A server belongs to a working tree and, inside it, to the package it was started in.
export function placeOf(dir) {
  const real = canonical(dir);
  const top = gitToplevel(real) ?? real;
  return { top, pkg: packageDirOf(real, top) };
}

export const samePlace = (a, b) => Boolean(a && b) && a.top === b.top && a.pkg === b.pkg;

export const placeLabel = ({ top, pkg }) => path.relative(top, pkg) || path.basename(top);

// What an `ensure` asks for: the directory the server will run in, its program and its port.
// Setup that comes first in a --shell command (cd, export, source) is stepped over.
export function describeRequest({ cwd, shell = null, argv = [], port = null }) {
  let dir = canonical(cwd);
  let words = argv;
  if (shell !== null) {
    words = [];
    for (const list of shellCommands(shell)) {
      const first = list.find((word) => !ASSIGNMENT.test(word));
      if (first === 'cd') dir = path.resolve(dir, list[list.indexOf('cd') + 1] ?? '.');
      else if (first && !SETUP.has(first)) {
        words = list;
        break;
      }
    }
  }
  const place = placeOf(dir);
  const text = words.join(' ');
  const body = scriptBody(words, place.pkg);
  const command = shell ?? argv.join(' ');
  const known = programOf(text) ?? programOf(body);
  const first = words.find((word) => !ASSIGNMENT.test(word));
  return {
    place,
    // An unknown program is the same server only when the whole command is the same.
    program: known ?? `command ${hash(command)}`,
    name: known ?? (first ? path.basename(first) : 'server'),
    port: port ?? portFromCommand(text) ?? portFromCommand(body),
    commandHash: hash(command),
  };
}

function shellCommands(source) {
  try {
    return parseShell(source).map((cmd) => cmd.argv.map((word) => word.text));
  } catch {
    return [];
  }
}

// `pnpm dev` says nothing about the server; the script it runs does.
function scriptBody(words, pkg) {
  const index = words.findIndex((word) => !ASSIGNMENT.test(word));
  if (index < 0 || !SCRIPT_RUNNERS.has(path.basename(words[index]))) return '';
  const name = words[index + 1] === 'run' ? words[index + 2] : words[index + 1];
  const body = name ? packageScripts(pkg)[name] : null;
  return typeof body === 'string' ? body : '';
}

// One name per kind of server, however it was spelled: `ng s` is `ng serve`, `next` is `next dev`.
export function programOf(text) {
  const match = PROGRAM.exec(String(text ?? ''));
  if (!match) return null;
  const [, tool, sub] = match;
  if (tool === 'ng') return 'ng serve';
  if (tool === 'storybook' || tool === 'start-storybook') return 'storybook';
  if (tool === 'vite') return sub === 'preview' ? 'vite preview' : 'vite';
  if (FRAMEWORKS.has(tool)) return `${tool} ${sub && sub !== 'serve' && sub !== 's' ? sub : 'dev'}`;
  return tool;
}

export const recordId = (place, program) => hash(`${place.top}\n${place.pkg}\n${program}`);
export const logFile = (id) => path.join(SERVE_DIR, `${id}.log`);
export const useFile = (id) => path.join(SERVE_DIR, `${id}.used`);
const recordFile = (id) => path.join(SERVE_DIR, `${id}.json`);

// The record never holds the command: it may carry secrets, and other sessions read this file.
export function writeRecord(record) {
  fs.mkdirSync(SERVE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${recordFile(record.id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, recordFile(record.id));
}

export function removeRecord(id) {
  for (const file of [recordFile(id), useFile(id)]) fs.rmSync(file, { force: true });
}

// Only servers whose runner is still that same process; what a dead runner left is cleared.
export function readRecords({ alive = isAlive, ticks = startTicks } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(SERVE_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    const record = readJson(path.join(SERVE_DIR, name));
    if (!record?.id || !record.runner) continue;
    const live = alive(record.runner) && (!record.born || ticks(record.runner) === record.born);
    if (live) records.push(record);
    else removeRecord(record.id);
  }
  return records;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Rewriting the file is the sign of use the server's runner watches for.
export function touchUse(id, session8, now = new Date()) {
  fs.mkdirSync(SERVE_DIR, { recursive: true, mode: 0o700 });
  const users = { ...readUse(id), [session8]: now.toISOString() };
  fs.writeFileSync(useFile(id), `${JSON.stringify(users)}\n`, { mode: 0o600 });
}

export const readUse = (id) => readJson(useFile(id)) ?? {};

export function otherUsers(id, session8, withinSeconds, now = Date.now()) {
  return Object.entries(readUse(id))
    .filter(([user, at]) => user !== session8 && now - Date.parse(at) <= withinSeconds * 1000)
    .map(([user]) => user);
}

// One `ensure` at a time per directory: the check and the start must not interleave.
export async function withLock(place, seconds, action) {
  fs.mkdirSync(SERVE_DIR, { recursive: true, mode: 0o700 });
  const dir = path.join(SERVE_DIR, `${hash(`${place.top}\n${place.pkg}`)}.lock`);
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (lockIsStale(dir)) fs.rmSync(dir, { recursive: true, force: true });
      else if (Date.now() >= deadline) return null;
      else await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  try {
    return await action();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function lockIsStale(dir) {
  let holder = 0;
  try {
    holder = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  } catch {
    holder = 0;
  }
  if (holder > 0) return !isAlive(holder);
  try {
    return Date.now() - fs.statSync(dir).mtimeMs > LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

// The server outlives the session that starts it, so it must not look like part of that session
// or of the guard job `ensure` was called from.
export function runnerEnv(env = process.env) {
  const clean = { ...env };
  const nested = Boolean(env.CLAUDE_KIT_GUARD_UNIT);
  for (const key of [...GUARD_ENV, ...SESSION_ENV]) delete clean[key];
  if (nested && clean.NODE_OPTIONS) {
    const options = clean.NODE_OPTIONS.replace(/(^|\s)--max-old-space-size=\d+/g, ' ').trim();
    if (options) clean.NODE_OPTIONS = options;
    else delete clean.NODE_OPTIONS;
  }
  return clean;
}
