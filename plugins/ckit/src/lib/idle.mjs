// Tells when a long-running job (a dev server, a headless browser) has gone unused: nothing is
// connected to the ports it listens on, it spends no CPU and nobody has asked for it.
import fs from 'node:fs';
import path from 'node:path';
import { connectionCount, hasProcNet, listeningPorts } from './net.mjs';

const PORTS_EVERY_MS = 15_000;
const PORTS_SEARCH_MS = 3000;
const QUICK_SEARCHES = 10;
const BUSY_CORES = 0.25;
// Without /proc every count starts lsof, which costs too much to do on each look.
const COUNT_EVERY_MS = 5000;

// `needsPort` is for a job that may have no port at all (a one-shot browser run): it is then
// never called unused. `cpuDir` and `file` are optional signs of use: a cgroup and a touched file.
export function idleWatch({
  seconds,
  pids,
  file = null,
  cpuDir = null,
  needsPort = false,
  now = Date.now,
  sockets = { connectionCount, listeningPorts },
  countEveryMs = hasProcNet() ? 0 : COUNT_EVERY_MS,
}) {
  let lastUsed = now();
  let ports = [];
  let portsAt = -Infinity;
  let searches = 0;
  let cpu = null;
  let connected = false;
  let countedAt = -Infinity;

  // A job that just started is asked often for its port; one that still has none, rarely.
  const refreshPorts = (at) => {
    const quick = !ports.length && searches < QUICK_SEARCHES;
    if (at - portsAt < (quick ? PORTS_SEARCH_MS : PORTS_EVERY_MS)) return;
    ports = sockets.listeningPorts(pids());
    portsAt = at;
    searches++;
  };
  const inUse = (at) => {
    if (!ports.length) return needsPort;
    if (at - countedAt >= countEveryMs) {
      connected = sockets.connectionCount(ports) > 0;
      countedAt = at;
    }
    return connected;
  };
  const busy = (at) => {
    const usec = cpuDir ? cpuUsage(cpuDir) : null;
    const before = cpu;
    cpu = usec === null ? null : { usec, at };
    if (!before || !cpu || at <= before.at) return false;
    return (cpu.usec - before.usec) / 1000 / (at - before.at) >= BUSY_CORES;
  };
  const asked = () => {
    const touched = file ? mtime(file) : null;
    return touched !== null && touched > lastUsed;
  };

  return {
    ports: () => ports,
    // Seconds since the job was last used; 0 while it is in use.
    idleSeconds() {
      const at = now();
      refreshPorts(at);
      // Each sign is read on every call: the CPU reading needs its previous value.
      const signs = [inUse(at), busy(at), asked()];
      if (signs.some(Boolean)) lastUsed = at;
      return (at - lastUsed) / 1000;
    },
    expired() {
      return seconds > 0 && this.idleSeconds() >= seconds;
    },
  };
}

function cpuUsage(dir) {
  try {
    const match = /^usage_usec (\d+)/m.exec(fs.readFileSync(path.join(dir, 'cpu.stat'), 'utf8'));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}
