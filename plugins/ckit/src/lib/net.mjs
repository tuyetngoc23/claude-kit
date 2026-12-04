// Local TCP sockets: who listens on a port, in which directory that process runs, and whether
// anything is connected to it. Linux reads /proc; elsewhere lsof answers the same questions.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { PROC } from './procfs.mjs';

const LISTEN = 0x0a;
const CLOSED = 0x07;
const PROC_TABLES = [`${PROC}/net/tcp`, `${PROC}/net/tcp6`];
const PORT_FLAG = /(?:^|\s)(?:-p|--port)(?:=|\s+)(\d{2,5})(?=\s|$)/;
const PORT_VARIABLE = /(?:^|\s)PORT=(\d{2,5})(?=\s|$)/;
const LOCAL_URL = /(?:\blocalhost|\b127\.0\.0\.1|\[::1\]|\b0\.0\.0\.0):(\d{2,5})\b/g;
const MAX_PORT = 65535;

export const hasProcNet = () => fs.existsSync(PROC_TABLES[0]);

// Without /proc the answers come from lsof; a machine with neither cannot tell who listens.
export const canSeeSockets = () => hasProcNet() || !spawnSync('lsof', ['-v']).error;

export function parseProcNet(text) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || !/^\d+:$/.test(fields[0])) continue;
    const local = endpoint(fields[1]);
    const remote = endpoint(fields[2]);
    if (!local || !remote) continue;
    rows.push({
      localPort: local.port,
      remotePort: remote.port,
      remoteLoopback: remote.loopback,
      state: parseInt(fields[3], 16),
      inode: fields[9],
    });
  }
  return rows;
}

function endpoint(text) {
  const colon = text.lastIndexOf(':');
  const port = colon < 0 ? NaN : parseInt(text.slice(colon + 1), 16);
  if (!Number.isInteger(port)) return null;
  return { port, loopback: isLoopback(text.slice(0, colon).toUpperCase()) };
}

// The kernel prints each 32-bit word in host order: 127.0.0.1 is 0100007F and ::1 ends in 01000000.
function isLoopback(hex) {
  if (hex.length === 8) return hex.endsWith('7F');
  if (hex === '00000000000000000000000001000000') return true;
  return hex.length === 32 && hex.startsWith('0000000000000000FFFF0000') && hex.endsWith('7F');
}

export function readSockets() {
  const rows = [];
  for (const file of PROC_TABLES) {
    try {
      rows.push(...parseProcNet(fs.readFileSync(file, 'utf8')));
    } catch {
      continue;
    }
  }
  return rows;
}

// Maps socket inodes to the first process that holds them open; other users' processes stay unknown.
export function socketOwners(inodes, pids = procPids()) {
  const wanted = new Set(inodes.map(String));
  const owners = new Map();
  for (const pid of pids) {
    let names;
    try {
      names = fs.readdirSync(`${PROC}/${pid}/fd`);
    } catch {
      continue;
    }
    for (const name of names) {
      const inode = /^socket:\[(\d+)\]$/.exec(readLink(`${PROC}/${pid}/fd/${name}`) ?? '')?.[1];
      if (inode && wanted.has(inode) && !owners.has(inode)) owners.set(inode, pid);
    }
  }
  return owners;
}

function procPids() {
  try {
    return fs
      .readdirSync(PROC)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function readLink(file) {
  try {
    return fs.readlinkSync(file);
  } catch {
    return null;
  }
}

// Null when nothing listens; a pid of null means the listener belongs to someone this user cannot see.
export function listenerOf(port, rows) {
  if (!rows && !hasProcNet()) return lsofListener(port);
  const inodes = (rows ?? readSockets())
    .filter((row) => row.state === LISTEN && row.localPort === port)
    .map((row) => row.inode);
  if (!inodes.length) return null;
  const pid = [...socketOwners(inodes).values()][0] ?? null;
  return { port, pid, cwd: pid ? cwdOf(pid) : null };
}

export function cwdOf(pid) {
  if (hasProcNet()) return readLink(`${PROC}/${pid}/cwd`);
  return parseLsof(lsof(['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])).names[0] ?? null;
}

export function listeningPorts(pids, rows) {
  if (!pids.length) return [];
  if (!rows && !hasProcNet())
    return portsOf(
      parseLsof(lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pids.join(','), '-Fn'])),
    );
  const listening = (rows ?? readSockets()).filter((row) => row.state === LISTEN);
  const owners = socketOwners(
    listening.map((row) => row.inode),
    pids,
  );
  const ports = listening.filter((row) => owners.has(row.inode)).map((row) => row.localPort);
  return [...new Set(ports)].sort((a, b) => a - b);
}

// Counts both ends on this machine: a closed connection lingers on one of them in TIME_WAIT, so
// a request that came and went between two samples is still seen.
export function connectionCount(ports, rows) {
  if (!ports.length) return 0;
  if (!rows && !hasProcNet())
    return ports.reduce(
      (sum, port) =>
        sum + parseLsof(lsof(['-nP', `-iTCP:${port}`, '-sTCP:ESTABLISHED', '-Fp'])).pids.length,
      0,
    );
  const wanted = new Set(ports);
  return (rows ?? readSockets()).filter(
    (row) =>
      row.state !== LISTEN &&
      row.state !== CLOSED &&
      (wanted.has(row.localPort) || (row.remoteLoopback && wanted.has(row.remotePort))),
  ).length;
}

export function isListening(port, rows) {
  if (!rows && !hasProcNet()) return lsofPid(port) !== null;
  return (rows ?? readSockets()).some((row) => row.state === LISTEN && row.localPort === port);
}

// One reading of every listener answers for all candidates: lsof is too slow to ask per port.
export function freePortAfter(port, rows) {
  const taken = new Set(
    rows || hasProcNet()
      ? (rows ?? readSockets()).filter((row) => row.state === LISTEN).map((row) => row.localPort)
      : portsOf(parseLsof(lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn']))),
  );
  for (let next = port + 1; next <= Math.min(port + 200, MAX_PORT); next++)
    if (!taken.has(next)) return next;
  return null;
}

export function portFromCommand(text) {
  const source = String(text ?? '');
  const port = Number((PORT_FLAG.exec(source) ?? PORT_VARIABLE.exec(source))?.[1]);
  return port > 0 && port <= MAX_PORT ? port : null;
}

export function localPorts(text) {
  const ports = [...String(text ?? '').matchAll(LOCAL_URL)].map((match) => Number(match[1]));
  return [...new Set(ports)].filter((port) => port > 0 && port <= MAX_PORT);
}

function lsofListener(port) {
  const pid = lsofPid(port);
  return pid ? { port, pid, cwd: cwdOf(pid) } : null;
}

const lsofPid = (port) =>
  parseLsof(lsof(['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])).pids[0] ?? null;

function lsof(args) {
  const run = spawnSync('lsof', args, { encoding: 'utf8', timeout: 5000 });
  return run.stdout ?? '';
}

// `lsof -F` prints one field per line: p<pid>, f<descriptor>, n<name>.
export function parseLsof(text) {
  const lines = String(text ?? '').split('\n');
  return {
    pids: lines.filter((line) => /^p\d+$/.test(line)).map((line) => Number(line.slice(1))),
    names: lines.filter((line) => line.startsWith('n')).map((line) => plainName(line.slice(1))),
  };
}

const ESCAPED = { '\\': '\\', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

// lsof writes a backslash as \\ and, outside a UTF-8 locale, each byte of an accented letter as
// \xNN. A name is put back together byte by byte, or the directory it names would not exist.
function plainName(name) {
  if (!name.includes('\\')) return name;
  const bytes = Buffer.from(name).toString('latin1');
  const plain = bytes.replace(/\\(\\|[bfnrt]|x[0-9a-f]{2})/g, (_, code) =>
    code.length === 3 ? String.fromCharCode(parseInt(code.slice(1), 16)) : ESCAPED[code],
  );
  return Buffer.from(plain, 'latin1').toString();
}

function portsOf({ names }) {
  const ports = names.map((name) => Number(/:(\d+)$/.exec(name)?.[1])).filter((port) => port > 0);
  return [...new Set(ports)].sort((a, b) => a - b);
}
