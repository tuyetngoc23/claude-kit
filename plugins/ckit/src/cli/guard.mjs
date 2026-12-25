// Usage: ckit guard status | run [--label <kind>] [--reserve <MB>] [--cap <MB>] [--wait <s>] [--session <id>]
//        [--idle <s>] (-- <argv...> | --shell '<command>') | release [--session <id>] [--label <kind>] [--all] [--force]
import { loadConfig } from '../lib/config.mjs';
import { admission, enclosing, family, swapCredit } from '../lib/grant.mjs';
import { temporaryEntries } from '../lib/installs.mjs';
import { guardJobs, stopJobs } from '../lib/jobs.mjs';
import {
  floorOf,
  formatMB,
  pressureText,
  readMemory,
  readPeaks,
  readPressure,
  sessionTag,
  swapText,
} from '../lib/memory.mjs';
import { openQueue } from '../lib/queue.mjs';
import { sessionIdFromEnv } from '../lib/root.mjs';
import { isAvailable, killProcesses, orphanProcesses } from '../lib/scope.mjs';
import { holders, runJob } from './guard-job.mjs';

export { consumers, lowPriority } from './guard-job.mjs';

export async function run(argv) {
  const [sub, ...rest] = argv;
  return main(sub, parseArgs(rest));
}

async function main(command, opts) {
  switch (command) {
    case 'status':
      return status();
    case 'run':
      return runJob(opts, usage);
    case 'release':
      return release(opts);
    default:
      return usage();
  }
}

function usage() {
  console.error(
    'usage: ckit guard status | run [--label <kind>] [--reserve <MB>] [--cap <MB>] [--wait <s>] [--session <id>] [--idle <s>] (-- <argv...> | --shell <cmd>) | release [--session <id>] [--label <kind>] [--all] [--force]',
  );
  return 2;
}

function status() {
  const mem = readMemory();
  const psi = readPressure();
  const scoped = isAvailable();
  const running = guardJobs(scoped);
  const config = loadConfig();
  const floorMB = floorOf(config);
  const creditMB = swapCredit({
    ...mem,
    some10: psi.some10,
    setting: config.memoryGuard?.swapCredit,
  });
  // Asked from inside a job, it answers for a job started there, as the start of one would.
  const around = enclosing();
  const queue = openQueue(scoped);
  const verdict = admission({
    availableMB: mem.availableMB,
    full10: psi.full10,
    level: psi.level,
    running,
    needMB: 0,
    floorMB,
    creditMB,
    around,
    hosts: around.length ? queue.hosts() : [],
  });
  const { inside } = family(running, around);
  const part = inside.length ? ` as a part of ${inside.at(-1).label}` : '';
  const peaks = Object.entries(readPeaks()).map(
    ([label, peak]) =>
      `${label} ${formatMB(peak?.peakMB)} (${String(peak?.at ?? '?').slice(0, 10)})`,
  );
  const orphans = orphanProcesses({ active: running });
  const toKill = orphans.filter((orphan) => orphan.action === 'kill');
  const toReview = orphans.filter((orphan) => orphan.action === 'review');
  const temporary = temporaryEntries().flatMap((entry) => entry.names);
  console.log(
    `memory-guard: RAM ${formatMB(mem.totalMB)} · available ${formatMB(mem.availableMB)} · ${swapText(mem)} · ${pressureText(psi)}${scoped ? '' : ' · no systemd user manager: jobs run without a cgroup cap'}`,
  );
  // Where the system gives a verdict (macOS), what is free is not all a job can start on.
  const alone =
    psi.level === 'normal'
      ? ' · while the system reports its memory as normal, one job at a time starts whatever is free'
      : '';
  console.log(
    `budget: floor ${formatMB(floorMB)} · free for jobs ${formatMB(verdict.freeForJobsMB)}${part}${creditMB > 0 ? `, ${formatMB(creditMB)} of it swap credit` : ''} · running ${running.length}${running.length ? `: ${holders(running)}` : ''}${alone}`,
  );
  console.log(`waiting: ${waiting(queue)}`);
  console.log(`peaks: ${peaks.length ? peaks.join(' · ') : 'none measured yet'}`);
  console.log(
    `orphans: ${orphans.length ? `${toKill.length} killed on release${toKill.length ? ` (${describeProcesses(toKill)})` : ''}, ${toReview.length} to review${toReview.length ? ` (${describeProcesses(toReview)})` : ''}` : 'none'}`,
  );
  console.log(
    `temporary installs: ${temporary.length ? `${temporary.join(', ')} (ckit installs list)` : 'none'}`,
  );
  return 0;
}

function waiting(queue, now = Date.now()) {
  const jobs = queue.waiters();
  if (!jobs.length) return 'none';
  const why = (job) => {
    if (job.hopeless) return ', no running job will give that much back';
    return job.turn ? ', waits for its turn' : '';
  };
  return jobs
    .sort((a, b) => a.since - b.since)
    .map(
      (job) =>
        `${job.label} needs ${formatMB(job.needMB)} (${Math.round((now - job.since) / 1000)}s${why(job)})`,
    )
    .join(', ');
}

async function release(opts) {
  const before = readMemory().availableMB;
  const scopes = guardJobs();
  // `release --label chrome` means this session's browser, so the session comes from the Bash tool.
  const session = opts.session ?? (opts.label ? sessionIdFromEnv() : null);
  const session8 = session ? sessionTag(session) : null;
  const targets = scopes.filter(
    (scope) =>
      (opts.all || !scope.runnerAlive || (session8 && scope.session8 === session8)) &&
      (!opts.label || scope.label === opts.label),
  );
  const processes = stopJobs(targets).reduce((sum, stopped) => sum + stopped.killed, 0);
  // Naming a label asks for those jobs only; the sweep for orphans belongs to a plain release.
  const orphans = opts.label
    ? []
    : orphanProcesses({ active: scopes.filter((scope) => !targets.includes(scope)) });
  const toKill = orphans.filter(
    (orphan) => orphan.action === 'kill' || (opts.force && orphan.action === 'review'),
  );
  killProcesses(toKill.map((orphan) => orphan.pid));
  const review = orphans.filter((orphan) => orphan.action === 'review' && !opts.force);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = readMemory().availableMB;
  console.log(
    `memory-guard: released · scopes stopped ${targets.length} (${processes} process(es)) · orphans killed ${toKill.length} · available ${formatMB(before)} → ${formatMB(after)}`,
  );
  if (review.length)
    console.log(`memory-guard: review before killing (use --force): ${describeProcesses(review)}`);
  return 0;
}

function describeProcesses(rows) {
  return rows
    .slice(0, 4)
    .map((row) => `pid ${row.pid} ${row.args.slice(0, 60)} (${formatMB(row.rssMB)})`)
    .join(', ');
}

function parseArgs(args) {
  const opts = {
    argv: [],
    stray: [],
    shell: null,
    label: null,
    session: null,
    wait: null,
    reserve: null,
    cap: null,
    idle: null,
    idleFile: null,
    all: false,
    force: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      opts.argv = args.slice(i + 1);
      break;
    } else if (arg === '--shell') opts.shell = args[++i] ?? '';
    else if (arg === '--label') opts.label = args[++i];
    else if (arg === '--session') opts.session = args[++i];
    else if (arg === '--wait') opts.wait = Number(args[++i]);
    else if (arg === '--reserve') opts.reserve = Number(args[++i]);
    else if (arg === '--cap') opts.cap = Number(args[++i]);
    else if (arg === '--idle') opts.idle = Number(args[++i]);
    else if (arg === '--idle-file') opts.idleFile = args[++i] ?? null;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--force') opts.force = true;
    else opts.stray.push(arg);
  }
  for (const key of ['wait', 'reserve', 'cap'])
    if (opts[key] !== null && !(opts[key] > 0)) opts[key] = null;
  // `--idle 0` is a real choice: it keeps the job up however long it goes unused.
  if (opts.idle !== null && !(opts.idle >= 0)) opts.idle = null;
  return opts;
}
