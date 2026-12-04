// Usage: ckit serve ensure [--port <n>] [--wait <s>] [--reserve <MB>] [--cap <MB>] (-- <argv...> | --shell '<command>')
//        | status | stop [--port <n>] [--force] | log [--port <n>] [--lines <n>]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { guardJobs } from '../lib/jobs.mjs';
import { formatMB, sessionTag } from '../lib/memory.mjs';
import {
  connectionCount,
  freePortAfter,
  hasProcNet,
  isListening,
  listenerOf,
  listeningPorts,
  readSockets,
} from '../lib/net.mjs';
import { sessionIdFromEnv } from '../lib/root.mjs';
import { descendants, endRunners, isAlive, isAvailable, startTicks } from '../lib/scope.mjs';
import {
  describeRequest,
  logFile,
  otherUsers,
  placeLabel,
  placeOf,
  readRecords,
  readUse,
  recordId,
  removeRecord,
  runnerEnv,
  samePlace,
  SHARED_SESSION,
  touchUse,
  useFile,
  withLock,
  writeRecord,
} from '../lib/serve.mjs';

const USAGE =
  "usage: ckit serve ensure [--port <n>] [--wait <s>] [--reserve <MB>] [--cap <MB>] (-- <argv...> | --shell '<command>') | status | stop [--port <n>] [--force] | log [--port <n>] [--lines <n>]\n";
const CKIT = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// Short enough for `ensure` to answer within the Bash tool's default two minutes.
const DEFAULT_WAIT_S = 45;
const START_S = 60;
const IDLE_S = 900;
const POLL_MS = 500;
const PORT_GRACE_MS = 5000;
const STOP_WAIT_MS = 15_000;
const EXIT_WAIT_MS = 2000;
const EXIT_POLL_MS = 20;
const LOG_LINES = 40;
const FAILURE_LINES = 15;
const EX_NOT_READY = 3;
const EX_OTHER_DIRECTORY = 4;
const EX_TEMPFAIL = 75;

const url = (port) => `http://localhost:${port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sockets = () => (hasProcNet() ? readSockets() : undefined);
const idleSeconds = (config) => config.memoryGuard?.idleSeconds?.serve ?? IDLE_S;

export async function run(argv) {
  const [sub, ...rest] = argv;
  const opts = parseArgs(rest);
  switch (sub) {
    case 'ensure':
      return ensure(opts);
    case 'status':
      return status();
    case 'stop':
      return stop(opts);
    case 'log':
      return log(opts);
    default:
      process.stderr.write(USAGE);
      return 2;
  }
}

async function ensure(opts) {
  if (opts.stray.length || (opts.shell === null && !opts.argv.length)) {
    process.stderr.write(
      `serve: give the server's command after "--" or in --shell '<command>'.\n${USAGE}`,
    );
    return 2;
  }
  if (opts.shell !== null && /(^|[^&])&\s*$/.test(opts.shell)) {
    console.error(
      'serve: leave out the trailing "&": ensure puts the server in the background itself and returns once it listens.',
    );
    return 2;
  }
  const request = describeRequest({ cwd: process.cwd(), ...opts });
  const wait = opts.wait ?? DEFAULT_WAIT_S;
  const outcome = await withLock(request.place, wait + START_S, () => settle(request, opts, wait));
  if (outcome !== null) return outcome;
  console.error(
    'serve: another ensure is still starting a server for this directory; run it again in a moment.',
  );
  return EX_TEMPFAIL;
}

// In order: the asked port decides, then a server this directory already has, then a new one.
async function settle(request, opts, wait) {
  const session8 = sessionTag(sessionIdFromEnv());
  const records = readRecords();
  const rows = sockets();
  const mine = records.filter((record) => samePlace(record, request.place));
  if (request.port) {
    const listener = listenerOf(request.port, rows);
    if (listener) {
      const owner = listener.cwd ? placeOf(listener.cwd) : null;
      if (!samePlace(owner, request.place)) return refuse(request, listener, mine, rows);
      // A server whose first ensure stopped waiting has a record without its port yet.
      const known =
        mine.find((item) => item.port === request.port) ??
        mine.find((item) => !item.port && item.program === request.program);
      if (known && !known.port) writeRecord({ ...known, port: request.port });
      const server = known ? { ...known, port: request.port } : null;
      return reuse(request, server ?? { port: request.port, pid: listener.pid }, session8);
    }
  }
  const same = mine.find((record) => record.program === request.program);
  if (same?.port && isListening(same.port, rows)) return reuse(request, same, session8);
  if (same) {
    touchUse(same.id, session8);
    return ready(same, wait);
  }
  return start(request, opts, wait, session8);
}

function reuse(request, server, session8) {
  if (server.id) touchUse(server.id, session8);
  const details = server.id
    ? [server.name, placeLabel(request.place), `up ${age(server.startedAt)}`]
    : [
        `pid ${server.pid} in ${placeLabel(request.place)}`,
        'not started by ckit serve, so ckit will not stop it',
      ];
  console.log(`serve: reusing ${url(server.port)} · ${details.join(' · ')}`);
  if (request.port && request.port !== server.port)
    console.log(
      `serve: the command asked for port ${request.port}; this directory already runs this server, and one is enough.`,
    );
  return 0;
}

function refuse(request, listener, mine, rows) {
  const owner = listener.cwd ? `${listener.cwd}, pid ${listener.pid}` : 'a process ckit cannot see';
  console.error(
    `serve: port ${request.port} is taken by a server of another directory (${owner}). A directory never uses another directory's server: its code is not this code.`,
  );
  const own = mine.find((record) => record.port && isListening(record.port, rows));
  const free = freePortAfter(request.port, rows);
  console.error(
    own
      ? `serve: this directory's server is ${url(own.port)} (${own.name}); use that one.`
      : `serve: this directory has no server yet${free ? `; port ${free} is free: put it in the command and run ensure again` : ''}.`,
  );
  return EX_OTHER_DIRECTORY;
}

function start(request, opts, wait, session8) {
  const id = recordId(request.place, request.program);
  touchUse(id, session8);
  const out = fs.openSync(logFile(id), 'w', 0o600);
  const job = opts.shell !== null ? ['--shell', opts.shell] : ['--', ...opts.argv];
  const budget = ['reserve', 'cap'].flatMap((key) => (opts[key] ? [`--${key}`, opts[key]] : []));
  const guard = [
    ...[process.execPath, CKIT, 'guard', 'run', '--label', 'serve', '--session', SHARED_SESSION],
    ...['--wait', wait, '--idle', idleSeconds(loadConfig()), '--idle-file', useFile(id)],
    ...budget,
    ...job,
  ].map(String);
  // A scope of its own takes the runner out of the cgroup of the terminal, or of the guard job
  // `ensure` was called from, so it is not stopped along with either.
  const wrap = isAvailable()
    ? ['systemd-run', '--user', '--scope', '--collect', '--quiet', `--unit=${wrapper(id)}`, '--']
    : [];
  const argv = [...wrap, ...guard];
  const child = spawn(argv[0], argv.slice(1), {
    cwd: process.cwd(),
    env: runnerEnv(),
    detached: true,
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  const state = { code: null };
  child.on('exit', (code) => (state.code = code ?? 1));
  child.on('error', () => (state.code = 127));
  child.unref();
  const record = {
    id,
    ...request.place,
    program: request.program,
    name: request.name,
    commandHash: request.commandHash,
    requested: request.port,
    port: null,
    runner: child.pid,
    born: child.pid ? startTicks(child.pid) : null,
    startedBy: session8,
    startedAt: new Date().toISOString(),
  };
  if (child.pid) writeRecord(record);
  return ready(record, wait, () => state.code, true);
}

const wrapper = (id) => `ckit-srv-${id}-${Date.now().toString(36)}`;

// Waits for the runner's job to listen. The URL comes from the socket, not from the command:
// a framework moves to the next port when the one it was given is taken.
async function ready(record, wait, exited = () => null, fresh = false) {
  const deadline = Date.now() + (wait + START_S) * 1000;
  let seenAt = null;
  for (;;) {
    const code = exited();
    if (code !== null || !record.runner) return failed(record, code);
    if (!isAlive(record.runner)) return failed(record, fresh ? await exitCode(exited) : null);
    const ports = listeningPorts(descendants(record.runner));
    if (ports.length) {
      seenAt ??= Date.now();
      const asked = ports.includes(record.requested);
      if (asked || !record.requested || Date.now() - seenAt >= PORT_GRACE_MS) {
        const port = asked ? record.requested : ports[0];
        writeRecord({ ...record, port });
        console.log(
          `serve: ${fresh ? 'started' : 'reusing'} ${url(port)} · ${record.name} · ${placeLabel(record)} · it stops by itself when unused; log: ckit serve log`,
        );
        if (record.requested && port !== record.requested)
          console.log(
            `serve: the command asked for port ${record.requested}, but the server listens on ${port}.`,
          );
        return 0;
      }
    }
    if (Date.now() >= deadline) {
      console.error(
        `serve: ${record.name} is running but listens on no port yet; see \`ckit serve log\` and run ensure again.`,
      );
      return EX_NOT_READY;
    }
    await sleep(POLL_MS);
  }
}

// A runner this process started shows as ended in the process table before its exit code
// arrives here. Reporting at once would turn the job's own code into 1.
async function exitCode(exited) {
  const deadline = Date.now() + EXIT_WAIT_MS;
  while (exited() === null && Date.now() < deadline) await sleep(EXIT_POLL_MS);
  return exited();
}

function failed(record, code) {
  const lines = tail(logFile(record.id), FAILURE_LINES);
  console.error(`serve: ${record.name} did not start${lines.length ? ':' : '.'}`);
  for (const line of lines) console.error(`  ${line}`);
  removeRecord(record.id);
  return code === EX_TEMPFAIL ? EX_TEMPFAIL : code || 1;
}

function status() {
  const records = readRecords();
  if (!records.length) {
    console.log('serve: no dev server started by ckit serve is running');
    return 0;
  }
  const here = placeOf(process.cwd());
  const scopes = guardJobs();
  const rows = sockets();
  for (const record of records) {
    const scope = scopes.find((item) => item.runner === record.runner);
    const clients = record.port ? connectionCount([record.port], rows) : 0;
    const users = Object.keys(readUse(record.id));
    const where = samePlace(record, here) ? placeLabel(record) : record.pkg;
    console.log(
      [
        `serve: ${record.port ? url(record.port) : 'starting'}`,
        record.name,
        samePlace(record, here) ? `${where} (this directory)` : `${where} (another directory)`,
        `up ${age(record.startedAt)}`,
        ...(scope ? [formatMB(scope.currentMB)] : []),
        clients ? 'in use' : 'nothing connected',
        ...(users.length ? [`asked for by ${users.join(', ')}`] : []),
      ].join(' · '),
    );
  }
  return 0;
}

function stop(opts) {
  const session8 = sessionTag(sessionIdFromEnv());
  const here = placeOf(process.cwd());
  const records = readRecords();
  const targets = records.filter((record) =>
    opts.port ? record.port === opts.port : samePlace(record, here),
  );
  if (!targets.length) {
    const listener = opts.port ? listenerOf(opts.port) : null;
    console.error(
      listener
        ? `serve: port ${opts.port} is not a server ckit serve started (pid ${listener.pid ?? '?'}); stop it where it was started.`
        : 'serve: no server started by ckit serve to stop here.',
    );
    return 1;
  }
  const window = idleSeconds(loadConfig()) || IDLE_S;
  let refused = 0;
  for (const record of targets) {
    const others = otherUsers(record.id, session8, window);
    const foreign = !samePlace(record, here);
    if (!opts.force && (others.length || foreign)) {
      refused++;
      console.error(
        `serve: ${record.port ? url(record.port) : 'the server'} (${record.name}) ${foreign ? `belongs to another directory (${record.pkg})` : `was asked for by other sessions (${others.join(', ')})`}; it stops by itself when unused. Stop it now only if the user asks: --force.`,
      );
      continue;
    }
    console.log(
      end(record)
        ? `serve: stopped ${record.port ? url(record.port) : 'the server'} (${record.name})`
        : `serve: ${record.name} (runner ${record.runner}) did not stop in time; run \`ckit guard release --all\` if it stays.`,
    );
  }
  return refused ? 1 : 0;
}

function end(record) {
  if (!endRunners([record.runner], STOP_WAIT_MS).length) return false;
  removeRecord(record.id);
  return true;
}

function log(opts) {
  const here = placeOf(process.cwd());
  const record = readRecords().find((item) =>
    opts.port ? item.port === opts.port : samePlace(item, here),
  );
  if (!record) {
    console.error('serve: no server started by ckit serve here; `ckit serve status` lists them.');
    return 1;
  }
  for (const line of tail(logFile(record.id), opts.lines ?? LOG_LINES)) console.log(line);
  return 0;
}

function tail(file, count) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-count);
  } catch {
    return [];
  }
}

function age(startedAt) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(startedAt)) / 60_000));
  return minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

function parseArgs(args) {
  const opts = {
    argv: [],
    stray: [],
    shell: null,
    port: null,
    wait: null,
    reserve: null,
    cap: null,
    lines: null,
    force: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      opts.argv = args.slice(i + 1);
      break;
    } else if (arg === '--shell') opts.shell = args[++i] ?? '';
    else if (arg === '--force') opts.force = true;
    else if (['--port', '--wait', '--reserve', '--cap', '--lines'].includes(arg))
      opts[arg.slice(2)] = Number(args[++i]);
    else opts.stray.push(arg);
  }
  for (const key of ['port', 'wait', 'reserve', 'cap', 'lines'])
    if (opts[key] !== null && !(opts[key] > 0)) opts[key] = null;
  return opts;
}
