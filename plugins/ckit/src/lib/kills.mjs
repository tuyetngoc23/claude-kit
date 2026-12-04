// Tells whether a Bash command would kill work that is not this session's alone: a dev server
// (every session of its directory shares it), a browser picked by name, another session's job.
import fs from 'node:fs';
import { killsIn, programName } from './heavy.mjs';
import { notedSession } from './jobs.mjs';
import { sessionTag } from './memory.mjs';
import { listenerOf } from './net.mjs';
import { PROC } from './procfs.mjs';
import { sessionIdFromEnv } from './root.mjs';
import { psRows, RUNNER_ARGS, UNIT_PREFIX } from './scope.mjs';
import { readRecords, SHARED_SESSION } from './serve.mjs';

const TOOLS = 'next|vite|nuxt|astro|storybook';
// A program, not a file or directory named after it: `.next/`, `vite.config.ts`, `next-env.d.ts`.
const SERVER = new RegExp(
  `(?<![\\w.-])(${TOOLS})(?![\\w./-])|\\b(${TOOLS})/(dist/)?bin/|\\bnext-server\\b|\\bwebpack-dev-server\\b|\\bng (serve|s)\\b`,
);
// The macOS application is spelled "Google Chrome".
const BROWSER = /\bchrom(e|ium)\b/i;
// As the whole pattern of a pkill these names match the servers and jobs of every session.
const WIDE = /^(node|ng|bun|deno)$/;
const UNIT = /(ckit-(?:mg|srv)-[^/\n]*)\.scope/;
const NUMBER = /(?<![\w.])\d{2,5}(?![\w.])/g;
const VARIABLE = /\$\{?([A-Za-z_]\w*)/g;
const SUBSTITUTION = /\$\(|`/;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const BY_NAME = new Set(['pkill', 'killall']);
// The programs that pick which process a kill without a literal pid will hit.
const SELECTORS = new Set([
  ...['ps', 'pgrep', 'pidof', 'lsof', 'ss', 'netstat', 'fuser'],
  ...['grep', 'egrep', 'fgrep', 'rg', 'awk'],
]);
const MAX_HOPS = 12;
const SHARED = sessionTag(SHARED_SESSION);

// Null, or what the command would kill: { kind: 'server' | 'browser' | 'wide' | 'job', … }.
export function sharedKill(command, { session8, scripts = {}, look = lookups() } = {}) {
  const { kills, commands } = killsIn(command, { scripts });
  return first(kills, (kill) => aimOf(kill, commands, session8, look));
}

function aimOf(kill, commands, session8, look) {
  const pids = (list) => first(list, (pid) => byPid(pid, session8, look));
  const ports = (words) => first(portsIn(words), (port) => byPort(port, session8, look));
  if (kill.program === 'fuser')
    return kill.args.some((arg) => /^-[a-zA-Z]*k/.test(arg)) ? ports(kill.args) : null;
  const literal = pids(pidsOf(kill.args));
  if (BY_NAME.has(kill.program)) return byName(kill.args) ?? literal ?? ports(kill.args);
  if (literal) return literal;
  const picked = pickedBy(kill, commands);
  return pids(picked.pids) ?? first(picked.texts, named) ?? ports(picked.texts);
}

const portsIn = (words) => [
  ...new Set(words.flatMap((word) => word.match(NUMBER) ?? []).map(Number)),
];

// What decides the target of a kill that names no pid: the pipeline feeding it through xargs,
// and whatever set the variables it uses. A variable set nowhere falls back to the whole line.
function pickedBy(kill, commands) {
  const feeding = kill.fed ? commands.filter((cmd) => cmd.chain === kill.chain) : [];
  const texts = selected(feeding);
  const pids = [];
  let unknown = false;
  for (const word of [...kill.args, ...feeding.flatMap((cmd) => cmd.words)]) {
    if (SUBSTITUTION.test(word)) texts.push(word);
    for (const [, name] of word.matchAll(VARIABLE)) {
      const values = valuesOf(name, commands);
      unknown ||= !values.length;
      for (const value of values) (/^\d{2,7}$/.test(value) ? pids : texts).push(value);
    }
  }
  return { pids: pids.map(Number), texts: unknown ? [...texts, ...selected(commands)] : texts };
}

const selected = (commands) =>
  commands
    .filter(({ words }) => SELECTORS.has(programName(words.find((w) => !ASSIGNMENT.test(w)))))
    .flatMap((cmd) => cmd.words);

// `PID=$(pgrep …)` and `for pid in $(pgrep …)` are the two ways a line names its target.
function valuesOf(name, commands) {
  return commands.flatMap(({ words }) => [
    ...words
      .filter((word) => word.startsWith(`${name}=`))
      .map((word) => word.slice(name.length + 1)),
    ...(words[0] === 'for' && words[1] === name ? words.slice(3) : []),
  ]);
}

function first(items, check) {
  for (const item of items) {
    const found = check(item);
    if (found) return found;
  }
  return null;
}

// `-9` is a signal; `-12345` after `--` is a process group, named by the pid of its leader.
function pidsOf(args) {
  return args
    .map((arg) => /^(?:-(\d{3,7})|(\d{2,7}))$/.exec(arg))
    .flatMap((match) => {
      const pid = Number(match?.[1] ?? match?.[2]);
      return pid ? [pid] : [];
    });
}

function byName(args) {
  return first(
    args.filter((arg) => !arg.startsWith('-')),
    (name) => named(name) ?? (WIDE.test(name) ? { kind: 'wide', name } : null),
  );
}

function named(text) {
  if (SERVER.test(text)) return { kind: 'server' };
  return BROWSER.test(text) ? { kind: 'browser' } : null;
}

function byPort(port, session8, look) {
  if (look.records().some((record) => record.port === port)) return { kind: 'server', port };
  const pid = look.listener(port)?.pid;
  return pid ? byPid(pid, session8, look) : null;
}

function byPid(pid, session8, look) {
  if (look.records().some((record) => record.runner === pid)) return { kind: 'server', pid };
  const session = jobSession(pid, look);
  if (session === SHARED) return { kind: 'server', pid };
  if (session) return session === session8 ? null : { kind: 'job', pid, session };
  return SERVER.test(look.args(pid)) ? { kind: 'server', pid } : null;
}

// The session a process works for: read from its guard scope, or from the runner above it when
// the process has left the scope (Chrome does) or there is no systemd to make one.
function jobSession(pid, look) {
  const unit = UNIT.exec(look.cgroup(pid))?.[1];
  if (unit?.startsWith(UNIT_PREFIX)) return unit.slice(UNIT_PREFIX.length, UNIT_PREFIX.length + 8);
  if (unit) return SHARED;
  for (let at = pid, hops = 0; at > 1 && hops < MAX_HOPS; hops++) {
    const args = look.args(at);
    if (RUNNER_ARGS.test(args))
      return sessionTag(/--session[= ](\S+)/.exec(args)?.[1] ?? look.session(at));
    at = look.parent(at);
  }
  return null;
}

// Every source is read at most once, and only when a kill command is really there.
function lookups() {
  let rows = null;
  let records = null;
  const row = (pid) => (rows ??= new Map(psRows().map((item) => [item.pid, item]))).get(pid);
  return {
    args: (pid) => row(pid)?.args ?? '',
    parent: (pid) => row(pid)?.ppid ?? 0,
    cgroup: (pid) => read(`${PROC}/${pid}/cgroup`),
    // Where the runner's environment cannot be read, the note it left names its session.
    session: (pid) => sessionIdFromEnv(environOf(pid)) ?? notedSession(pid),
    listener: (port) => listenerOf(port),
    records: () => (records ??= readRecords()),
  };
}

function environOf(pid) {
  const entries = read(`${PROC}/${pid}/environ`)
    .split('\0')
    .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]);
  return Object.fromEntries(entries);
}

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
