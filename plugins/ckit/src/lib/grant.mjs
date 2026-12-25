// Rules of the memory guard: what a job is granted, when a grant grows or shrinks, and when the
// machine is so short that a job has to stop. Pure: every reading comes in as a number.
import { BUDGETS, FLOOR_MB, formatMB, LONG_RUNNING, PSI_FULL_LIMIT } from './memory.mjs';

export const MIN_GRANT_MB = 128;
export const STEP_MB = 512;
const MIN_STEP_MB = 128;
// Below this much available memory the desktop's own pages start to be evicted.
export const CRITICAL_MB = 1024;
const FALL_TO_MB = 768;
const FALL_WITHIN_S = 5;
// A slower drop is within the noise of the reading.
const FALL_RATE_MB = 20;
const LOW_FOR_MS = 2000;
// How long macOS has to call its memory critical before a job is stopped for it.
const VERDICT_FOR_MS = 3000;
const PRESSURE_SPAN_MS = 3000;
const PRESSURE_SHARE = 0.15;
const SWAP_SHORT_MB = 512;
const PSI_SOME_LIMIT = 10;
const WORTH_STOPPING_MB = 256;
const CAP_MARGIN_MB = 64;
const HOLD_SECONDS = 300;
// Jobs that can be run again from their start without anyone noticing.
const BATCH = new Set(['typecheck', 'tests', 'build', 'verify', 'verify-tests', 'verify-build']);
const TEST_LABELS = new Set(['tests', 'verify', 'verify-tests']);
const KEY_WORDS = 3;
// A long-running job grows in small steps, and stopping a dev server that sessions are using
// costs more than a moment below the floor: its steps may reach this far into the floor.
const DIP_MB = 512;
const YIELD_IDLE_S = 60;
const YIELD_WAITED_MS = 15_000;

export const isBatch = (label) => BATCH.has(label);
export const isLongRunning = (label) => LONG_RUNNING.has(label);
export const isTestLabel = (label) => TEST_LABELS.has(label);

// A stalled test hits its own timeouts, so it is given up on sooner than a build.
export const blockedLimitMs = (label) => (isTestLabel(label) ? 3000 : 8000);

export const roomToGrow = (label, freeMB) => (freeMB ?? 0) + (isLongRunning(label) ? DIP_MB : 0);

// A job that was held at its grant needs more than was measured: its next run asks for the
// default of its label at least.
export function blockedSample(label, grantMB) {
  return Math.max(grantMB + STEP_MB, (BUDGETS[label] ?? BUDGETS.default).reserve);
}

// The waiting job an unused long-running job `unit` makes way for, or null. `waiters` carry
// { label, hopeless, turn, since, around }; one that waits for its turn starts without that memory.
export function yieldsTo({ idleSeconds, waiters, now, unit = null }) {
  if (!(idleSeconds >= YIELD_IDLE_S)) return null;
  // A job started inside this one would end with it: stopping for it frees nothing it can use.
  const own = (job) => unit != null && (job.around ?? []).includes(unit);
  const waiting = (job) =>
    isBatch(job.label) &&
    !job.hopeless &&
    !job.turn &&
    !own(job) &&
    now - job.since >= YIELD_WAITED_MS;
  return waiters.find(waiting) ?? null;
}

// Scope names end in the label, and a session tag in front of it may hold dashes of its own.
export function labelOf(name) {
  const known = Object.keys(BUDGETS)
    .sort((a, b) => b.length - a.length)
    .find((label) => name === label || name.endsWith(`-${label}`));
  return known ?? name.slice(name.lastIndexOf('-') + 1);
}

// The words that name a job, so that a light command does not share its measurements with a
// heavy one of the same label: the program and what it is asked to do, without options or paths.
const CLAUSE_END = /^(&&|\|\||[;|&])$|;$/;

export function commandKey(argv) {
  const shell = argv.length === 3 && argv[1] === '-c' && /(^|\/)(ba|z|da)?sh$/.test(argv[0]);
  const tokens = shell ? argv[2].trim().split(/\s+/) : argv;
  const words = [];
  for (let i = 0; i < tokens.length && words.length < KEY_WORDS; i++) {
    const token = String(tokens[i]).replace(/^['"]+|['"]+$/g, '');
    if (/^(&&|\|\||[;|&])$/.test(token)) {
      if (words.length) break;
    } else if (token === 'cd' && !words.length) i++;
    else if (token === 'export' && !words.length) {
      // What a clause exports sets the scene for the job and is not the job.
      while (i + 1 < tokens.length && !CLAUSE_END.test(tokens[i + 1])) i++;
      if (/[^;];$/.test(tokens[i + 1] ?? '')) i++;
    } else if (!/^-|=/.test(token)) {
      // A clause can end glued to its last word, as in `yarn build; yarn export`.
      const ends = token.endsWith(';');
      const name = ends ? token.slice(0, -1) : token;
      const word = name.slice(name.lastIndexOf('/') + 1).replace(/\.[cm]?js$/, '');
      if (word && !/^\d+$/.test(word)) words.push(word.toLowerCase());
      if (ends && words.length) break;
    }
  }
  return words.join(' ') || '?';
}

// What a job is granted at its start. A --reserve below half of what was measured is a guess
// that the measurements have already answered.
const withMargin = (mb) => Math.ceil(mb * 1.15) + 128;

export function needFor({
  baseMB,
  samples = [],
  reserveMB = null,
  capMB,
  mode = 'measured',
  hintMB = 0,
}) {
  const measured = samples.filter((mb) => mb > 0);
  const learned = measured.length ? withMargin(Math.max(...measured)) : null;
  // Before the first measurement, what the previous version saw of the label can only lower the
  // guess: its peaks counted page cache, so a label that stayed small under it is small.
  const guess = hintMB > 0 ? Math.min(baseMB, withMargin(hintMB)) : baseMB;
  let need = learned ?? guess;
  if (mode === 'base') need = Math.max(need, baseMB);
  if (reserveMB != null)
    need = learned === null ? reserveMB : Math.max(reserveMB, Math.ceil(learned / 2));
  return Math.min(Math.max(need, MIN_GRANT_MB), capMB);
}

// The cap of the one run after the kernel killed a job at a cap the guard chose. Half as much
// again: builds that outgrew the default of 4 G were seen to need 5 to 5.5 G.
export const raisedCap = (capMB) => Math.ceil(capMB * 1.5);

// The guard's own cap stays one step above the grant, so that a run a little higher than the
// measured ones (`samples`) is not killed. A cap somebody set (`overrides.cap`) is never moved.
export function budget(label, overrides = {}, samples = [], totalMB = null) {
  const base = BUDGETS[label] ?? BUDGETS.default;
  const measured = Math.max(0, ...samples);
  // What the previous version had learned keeps the cap where it was.
  const legacy = overrides.legacyPeakMB ?? 0;
  // The cap the kernel just killed this job at: its next run is known to take that much.
  const killedAtMB = overrides.killedAtMB ?? 0;
  const ceiling = totalMB ? Math.max(512, totalMB - (overrides.floorMB ?? FLOOR_MB)) : Infinity;
  const own = Math.max(
    base.cap,
    measured ? withMargin(measured) + STEP_MB : 0,
    legacy ? legacy + STEP_MB : 0,
    killedAtMB ? raisedCap(killedAtMB) : 0,
  );
  const capMB = Math.min(overrides.cap ?? own, ceiling);
  const needMB = needFor({
    baseMB: base.reserve,
    samples,
    reserveMB: overrides.reserve ?? null,
    capMB,
    mode: overrides.mode,
    hintMB: legacy,
  });
  return { label, capMB, needMB: Math.min(capMB, Math.max(needMB, killedAtMB)) };
}

export const swapShort = ({ swapFreeMB, swapTotalMB }) =>
  swapFreeMB == null || swapFreeMB < Math.max(SWAP_SHORT_MB, (swapTotalMB ?? 0) * 0.1);

// Free swap lets the kernel move idle programs out of the way, so half of it counts as room for
// jobs. Not while swap is short or the machine already stalls on memory: then it is no room.
export function swapCredit({ swapFreeMB, swapTotalMB, totalMB, some10 = null, setting = 'auto' }) {
  if (swapFreeMB == null || !swapTotalMB || swapShort({ swapFreeMB, swapTotalMB })) return 0;
  if (some10 != null && some10 >= PSI_SOME_LIMIT) return 0;
  const limit = Number.isFinite(setting) ? Math.max(0, setting) : (totalMB ?? 0) / 8;
  return Math.round(Math.min(swapFreeMB / 2, limit));
}

// What a cgroup holds that cannot be dropped without swap: its page cache and the kernel's
// reclaimable caches are already counted as available by the kernel.
export function usedMB(currentBytes, statText) {
  const field = (key) => Number(new RegExp(`^${key} (\\d+)`, 'm').exec(statText)?.[1] ?? 0);
  const reclaimable = field('active_file') + field('inactive_file') + field('slab_reclaimable');
  return Math.max(0, Math.round((currentBytes - reclaimable) / 1048576));
}

// The part of its grant a job has not taken yet. A long-running job that nothing holds to a
// grant counts, past its warm-up, for nothing or for one step: its cap would stop all others.
export function headroom(job) {
  const used = job.usedMB ?? job.currentMB ?? 0;
  const left = Math.max(0, (job.grantMB ?? job.reserveMB ?? 0) - used);
  const settled = isLongRunning(job.label) && job.ageS != null && job.ageS > HOLD_SECONDS;
  if (!settled || job.managed) return left;
  return job.plain ? 0 : Math.min(left, Math.max(STEP_MB, Math.ceil(used * 0.25)));
}

export function freeForJobs({ availableMB, creditMB = 0, floorMB = FLOOR_MB, running = [] }) {
  if (availableMB == null) return null;
  return availableMB + creditMB - floorMB - running.reduce((sum, job) => sum + headroom(job), 0);
}

// What waiting brings back: a job that ends gives back all it has. A long-running one does so
// only when this ckit runs it, because it then makes way for a waiting job once it is unused.
export function givesBack(running) {
  const later = (job) => {
    const all = Math.max(job.grantMB ?? job.reserveMB ?? 0, job.usedMB ?? job.currentMB ?? 0);
    if (!isLongRunning(job.label) || job.managed) return all;
    return job.plain && job.ageS != null ? headroom(job) : 0;
  };
  return running.reduce((sum, job) => sum + later(job), 0);
}

// The jobs a process was started in, the outermost first. A runner names its own job in the
// first variable and the whole line in the second, which a runner of an older ckit does not set.
export function enclosing(env = process.env) {
  const unit = env.CLAUDE_KIT_GUARD_UNIT;
  if (!unit) return [];
  const chain = (env.CLAUDE_KIT_GUARD_CHAIN ?? '').split(',').filter(Boolean);
  return chain.at(-1) === unit ? chain : [unit];
}

// `inside` are the jobs of `around` that still run, the nearest last: a job is a part of those
// it runs in, which wait for it and cannot end before it. `others` are the jobs it waits for.
export function family(running, around = [], hosts = []) {
  // systemd lists a job by the name of its scope, which a job is told without the `.scope`.
  const bare = (unit) => String(unit ?? '').replace(/\.scope$/, '');
  const named = (unit) => unit && running.find((job) => bare(job.unit) === unit);
  const inside = [around].flat().map(bare).map(named).filter(Boolean);
  if (!inside.length) return { inside, hosting: [], others: running };
  // `hosts` are the jobs in which a waiting job was started. To a job of another line they are
  // no job to wait for: they end after their own part, which may itself wait for this line.
  const waitedIn = new Set([hosts].flat().map(bare).filter(Boolean));
  const outside = running.filter((job) => !inside.includes(job));
  const hosting = outside.filter((job) => waitedIn.has(bare(job.unit)));
  return { inside, hosting, others: outside.filter((job) => !hosting.includes(job)) };
}

// `aheadMB` is what the jobs that have waited longer need: they are served first. `around` are
// the units of the jobs this one was started in, `hosts` those a waiting job was started in.
export function admission({
  availableMB,
  full10 = null,
  level = null,
  running = [],
  needMB,
  floorMB = FLOOR_MB,
  creditMB = 0,
  aheadMB = 0,
  around = [],
  hosts = [],
}) {
  // What the jobs around this one hold back is not held against it, and it does not wait behind
  // the jobs that wait: either would have it wait for the very jobs that wait for it.
  const { inside, others } = family(running, around, hosts);
  const ahead = inside.length ? 0 : aheadMB;
  // An unreadable amount holds nothing back: the guard queues only on what it could measure.
  const freeForJobsMB = freeForJobs({ availableMB, creditMB, floorMB, running: others });
  const stalls = full10 != null && full10 >= PSI_FULL_LIMIT ? `full avg10 ${full10}%` : null;
  // Where the system gives its own verdict (macOS), no job starts while that is critical.
  const pressure = level === 'critical' ? 'the system reports it as critical' : stalls;
  if (pressure)
    return {
      ok: false,
      kind: 'pressure',
      hopeless: false,
      freeForJobsMB,
      reason: `memory pressure (${pressure})`,
    };
  if (freeForJobsMB !== null && freeForJobsMB - ahead < needMB) {
    // A system that calls its own memory normal (macOS) has room the numbers do not show: there
    // a job starts while no other does, long-running ones aside, and jobs take turns.
    const alone = ahead <= 0 && !others.some((job) => !isLongRunning(job.label));
    if (level === 'normal' && alone)
      return { ok: true, kind: 'alone', hopeless: false, freeForJobsMB, reason: '' };
    const part = inside.length ? ` as a part of ${inside.at(-1).label}` : '';
    const kept =
      ahead > 0 ? `, of which ${formatMB(ahead)} is kept for jobs that have waited longer` : '';
    const warned = level === 'warning' ? ' (the system reports memory pressure: warning)' : '';
    // Waiting helps only when the jobs that will end give back enough.
    const short = freeForJobsMB + givesBack(others) < needMB;
    // Under a normal verdict the job then waits for its turn: it starts once it is alone.
    const turn = level === 'normal' && short;
    return {
      ok: false,
      kind: turn ? 'turn' : 'memory',
      hopeless: short && !turn,
      freeForJobsMB,
      reason: `needs ${formatMB(needMB)}, free for jobs ${formatMB(freeForJobsMB)}${part}${kept}${turn ? '; waits for its turn' : warned}`,
    };
  }
  // Worth a line at the start: counted like any other job, this one would have waited, for
  // room ('inside') or only behind the jobs that have waited longer ('first').
  const whole = inside.length ? freeForJobs({ availableMB, creditMB, floorMB, running }) : null;
  const asPart = whole !== null && whole - aheadMB < needMB;
  const kind = asPart ? (whole < needMB ? 'inside' : 'first') : '';
  return { ok: true, kind, hopeless: false, freeForJobsMB, reason: '' };
}

// Asked for before the grant is reached, so that a job that grows evenly never meets the brake.
// A small grant leaves a quarter of itself: a fixed margin would have it ask from its first moment.
export const wantsMore = ({ grantMB, usedMB: used }) =>
  grantMB - used < Math.max(grantMB * 0.15, Math.min(MIN_STEP_MB, grantMB * 0.25));

// The next grant, or null when the machine has too little left to make a step worth taking.
export function nextGrant({ grantMB, capMB, freeMB }) {
  const step = Math.max(STEP_MB, Math.ceil(grantMB * 0.25));
  const delta = Math.min(step, capMB - grantMB, Math.max(0, Math.floor(freeMB ?? 0)));
  if (delta <= 0) return null;
  return delta >= MIN_STEP_MB || grantMB + delta >= capMB ? grantMB + delta : null;
}

export const roomy = ({ grantMB, usedMB: used }) => grantMB - used > Math.max(1024, grantMB * 0.4);

// The margin stays above the point where the grant would be raised again at once.
export function trimTarget({ grantMB, usedMB: used }) {
  const target = used + Math.max(STEP_MB, Math.ceil(used * 0.25));
  return target <= grantMB - MIN_STEP_MB ? target : null;
}

// `samples` are the last seconds of the machine, oldest first: { at, availableMB, swapFreeMB,
// swapTotalMB, fullUs, level }. Answers why the machine is about to stall, or null.
export function machineCritical(samples, { floorMB = FLOOR_MB } = {}) {
  const last = samples.at(-1);
  if (!last) return null;
  // Where the system gives its own verdict (macOS), that it has stayed critical is the proof.
  if (last.level === 'critical') {
    const since = samples[samples.findLastIndex((sample) => sample.level !== 'critical') + 1];
    if (last.at - since.at >= VERDICT_FOR_MS) return 'critical';
  }
  if (last.availableMB == null) return null;
  // Where swap cannot be read (macOS) the system swaps as it sees fit: low memory proves nothing.
  if (last.swapFreeMB != null && swapShort(last)) {
    const low = (sample) => sample.availableMB < CRITICAL_MB && swapShort(sample);
    const firstLow = samples.findLastIndex((sample) => !low(sample)) + 1;
    if (firstLow < samples.length && last.at - samples[firstLow].at >= LOW_FOR_MS) return 'memory';
    const from = samples.find((sample) => last.at - sample.at <= PRESSURE_SPAN_MS) ?? last;
    const seconds = (last.at - from.at) / 1000;
    const rate = seconds >= 1 ? (from.availableMB - last.availableMB) / seconds : 0;
    const soon = last.availableMB - rate * FALL_WITHIN_S;
    if (rate >= FALL_RATE_MB && last.availableMB < floorMB && soon < FALL_TO_MB) return 'falling';
  }
  const share = stallShare(samples, PRESSURE_SPAN_MS);
  if (share !== null && share >= PRESSURE_SHARE && last.availableMB < floorMB) return 'pressure';
  return null;
}

// The share of the last `spanMs` in which every running task waited for memory.
export function stallShare(samples, spanMs) {
  const last = samples.at(-1);
  const from = samples.find((sample) => last.at - sample.at <= spanMs + 500);
  if (!from || last.fullUs == null || from.fullUs == null) return null;
  const span = last.at - from.at;
  return span >= spanMs - 500 ? (last.fullUs - from.fullUs) / (span * 1000) : null;
}

// Which job to stop: one held at its grant makes no progress anyway, then the youngest job that
// can be run again, then the youngest of the others.
export function shedVictim(jobs) {
  const worth = jobs.filter((job) => (job.usedMB ?? 0) >= WORTH_STOPPING_MB);
  const youngest = (list) => [...list].sort((a, b) => (b.bornMs ?? 0) - (a.bornMs ?? 0))[0] ?? null;
  const held = worth.filter(
    (job) => job.grantMB != null && job.grantMB < (job.capMB ?? Infinity) && atGrant(job),
  );
  return (
    youngest(held) ?? youngest(worth.filter((job) => !isLongRunning(job.label))) ?? youngest(worth)
  );
}

const atGrant = (job) => job.usedMB >= job.grantMB * 0.97;

export const reachedCap = ({ capMB, peakMB }) => peakMB >= capMB - CAP_MARGIN_MB;

// Whether the kernel killed a job at its own 'cap' or because the whole 'machine' was out of
// memory. A hit count is null where it could not be read, and then the grant has to tell.
export function killedAt({ ownHits = null, nearbyHits = null, grantMB, capMB, peakMB }) {
  if (reachedCap({ capMB, peakMB })) return 'cap';
  const hits = ownHits ?? nearbyHits;
  if (hits != null) return hits > 0 ? 'cap' : 'machine';
  return grantMB >= capMB ? 'cap' : 'machine';
}

export const WHY = {
  memory: 'almost no memory was available and swap was full',
  falling: 'available memory was falling fast and swap was full',
  pressure: 'programs were stalling on memory',
  critical: 'the system reported critical memory pressure',
};
