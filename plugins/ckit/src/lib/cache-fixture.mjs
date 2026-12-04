// A machine in a temp folder for the tests of `ckit cache`: its own home, state and config, so
// that no test reads or removes anything of the real ones. Import it before the code under test.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DAY = 86_400_000;
// Above the highest pid Linux and macOS give out: no process can have it.
export const DEAD = 2 ** 22 + 7;
export const HOST = 'test-host';
// The machine these tests describe runs Linux, whatever machine runs the tests.
export const PLATFORM = 'linux';
export const DOMAIN = 'linux:0123456789abcdef0123456789abcdef:pid:[4026531836]';

export const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-cache-')));
export const home = path.join(base, 'home');
export const outside = path.join(base, 'outside');
fs.mkdirSync(home);
fs.mkdirSync(outside);

// The variables that move a folder `ckit cache` looks at, or that make a place look refused.
const MOVERS = [
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_PLUGIN_CACHE_DIR',
  'CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE',
  'CLAUDE_CODE_PLUGIN_SEED_DIR',
  'CLAUDE_KIT_CONFIG',
  'CLAUDE_PID',
  'npm_config_cache',
  'NPM_CONFIG_CACHE',
];
export const ENV = {
  HOME: home,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'kit-config'),
  CLAUDE_KIT_ROOT: path.join(base, 'project'),
  // Claude Code's own variable for the temp folder of sessions, so that the real one stays unread.
  CLAUDE_CODE_TMPDIR: path.join(base, 'tmp'),
};
fs.mkdirSync(ENV.CLAUDE_KIT_ROOT);
for (const name of MOVERS) delete process.env[name];
Object.assign(process.env, ENV);

export const cleanUp = () => fs.rmSync(base, { recursive: true, force: true });

export function dir(...parts) {
  const made = path.join(...parts);
  fs.mkdirSync(made, { recursive: true });
  return made;
}

export function file(target, content = 'x') {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  return target;
}

// Sets the time of reading and writing of everything in `target` to `days` ago, the folders
// last: making a file is a write to its folder.
export function age(target, days, now = Date.now()) {
  const when = new Date(now - days * DAY);
  const walk = (current) => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) return fs.lutimesSync(current, when, when);
    if (stat.isDirectory())
      for (const name of fs.readdirSync(current)) walk(path.join(current, name));
    return fs.utimesSync(current, when, when);
  };
  walk(target);
  return target;
}

// The places of the machine, as the code under test will work them out for this home.
export const places = {
  versions: path.join(home, '.local', 'share', 'claude', 'versions'),
  locks: path.join(home, '.local', 'state', 'claude', 'locks'),
  launcher: path.join(home, '.local', 'bin', 'claude'),
  logs: path.join(home, '.cache', 'claude-cli-nodejs'),
  chromeConfig: path.join(home, '.config', 'google-chrome-headless'),
  chromeCache: path.join(home, '.cache', 'google-chrome-headless'),
  npx: path.join(home, '.npm', '_npx'),
  config: path.join(home, '.claude'),
};

// Process rows as `ps` gives them. The first two are this test and its parent, which a list
// must show before ckit believes it.
export function rowsOf(...more) {
  const uid = process.getuid();
  const own = [process.pid, process.ppid].map((pid) => ({
    pid,
    ppid: 1,
    uid,
    start: Date.now() - 60_000,
    args: 'node test',
  }));
  return [{ pid: 1, ppid: 0, uid: 0, start: 0, args: '/sbin/init' }, ...own, ...more];
}

// What `lsof -F pfn` answers for this test and for each [pid, folder] given, a process standing
// in that folder. The tests describe their machine: the real tool may be missing, slow or odd.
export const seen =
  (...held) =>
  () =>
    [[process.pid, '/'], ...held].map(([pid, folder]) => `p${pid}\nfcwd\nn${folder}\n`).join('');

const children = [];
// A process that stays until the test ends, for folders and binaries that must be seen in use.
export async function hold(command, args, options = {}) {
  const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], ...options });
  await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
  children.push(child);
  return child;
}
export const WAIT = ['-e', "process.stdin.on('end', () => process.exit(0)).resume();"];
export const endChildren = () => children.splice(0).forEach((child) => child.kill('SIGKILL'));

// A program a test can run from a path of its own: node starts under any name, with WAIT. A
// system tool may be one binary serving many names (uutils, busybox) that stops under another.
export function program(target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(process.execPath, target, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(target, 0o755);
  const tried = spawnSync(target, ['-e', ''], { encoding: 'utf8' });
  const why = tried.error ?? tried.stderr?.trim();
  if (tried.status !== 0) throw new Error(`the copy of node at ${target} does not start: ${why}`);
  return target;
}

// Whether the process still runs the file at `target`, asked after the code under test: a helper
// that ended early then reads as that, and not as a wrong verdict about its file.
export function runsFrom(pid, target) {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`).startsWith(target);
  } catch {
    return false;
  }
}

// A filesystem stamps a new entry by a clock that moves every few milliseconds: two folders made
// within one step carry the same time of creation, which nothing older than a moment ever does.
export const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);

// Every path that a list of items names must lie in the temp machine before anything is removed.
export function insideMachine(paths) {
  return paths.every((item) => typeof item === 'string' && item.startsWith(`${home}${path.sep}`));
}
