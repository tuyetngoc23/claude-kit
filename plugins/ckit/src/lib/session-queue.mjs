// The session queue of one directory. Sessions that run on their own take turns in it: every
// Claude Code process has one ticket, and the ticket with the lowest number holds the directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gatedWait } from './gate.mjs';
import { isSessionId, sessionDir, toRepoPath } from './manifest.mjs';
import { GIT_ROOT, isUnderRoot, QUEUE_DIR, ROOT } from './root.mjs';
import { isAlive, psRows, startTicks } from './scope.mjs';
import { pendingWork } from './session-queue-git.mjs';

export const TICKETS_DIR = path.join(QUEUE_DIR, 'tickets');
export const QUEUE_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'];
const GATE = path.join(QUEUE_DIR, 'gate');
const TICKET = /^(\d+)\.json$/;
const POLL_MS = 500;
const WAIT_MINUTES = 45;
// The first wait of a turn is this short where a user watches: the session then says whom it
// waits for, before it waits long. Long enough for a turn that is about to end.
const TELL_MS = 20_000;
// Claude Code ends a hook at the timeout in hooks.json (12 hours): one wait stays below it.
const MAX_WAIT_MINUTES = 715;
// A ticket last written this long before the machine started has no running process behind it.
const BOOT_SLACK_MS = 60_000;
const GARBAGE_MS = 2000;
const GIT_MS = 3000;
const GIT_SLOW_MS = 30_000;
// A command that needs the directory to itself keeps the others out for at most this long, and
// a session that was sent back while it waited for that has this long to make the call again.
const WIDE_MS = 30 * 60_000;
const WIDE_RETRY_MS = 5 * 60_000;

const positive = (value) => (Number(value) > 0 ? Number(value) : null);

// More sessions at once than this were never tried; any other value means one at a time.
export const MAX_LANES = 4;
const lanesOf = (value) =>
  Number.isInteger(Number(value)) && value >= 1 && value <= MAX_LANES ? Number(value) : 1;

// `raw` is the `sessionQueue` part of the config. The two variables let a test run in milliseconds.
export function queueSettings(raw = {}, env = process.env) {
  const pollMs = positive(env.CLAUDE_KIT_QUEUE_POLL_MS) ?? POLL_MS;
  const minutes = Math.min(positive(raw?.waitMinutes) ?? WAIT_MINUTES, MAX_WAIT_MINUTES);
  const modes = Array.isArray(raw?.modes) ? raw.modes : QUEUE_MODES;
  return {
    enabled: raw?.enabled !== false && env.CLAUDE_KIT_SESSION_QUEUE !== 'off',
    release: raw?.release === 'turn' ? 'turn' : 'pushed',
    modes: new Set(modes.filter((mode) => QUEUE_MODES.includes(mode))),
    sliceMs: positive(env.CLAUDE_KIT_QUEUE_WAIT_MS) ?? minutes * 60_000,
    pollMs,
    // The slower checks keep their pace relative to one look at the queue.
    gitEveryMs: pollMs * 20,
    watchMs: pollMs * 20,
    stickyMs: pollMs * 4,
    tellMs: positive(env.CLAUDE_KIT_QUEUE_TELL_MS) ?? TELL_MS,
    // How many sessions work in the directory at the same time (`sideBySide`).
    lanes: lanesOf(raw?.sideBySide),
  };
}

// Nobody watches a headless run, whatever its mode; a session in plan mode changes no file.
export const takesPart = (mode, settings, env = process.env) =>
  settings.modes.has(mode) || (env.CLAUDE_CODE_SESSION_ATTENDED === '0' && mode !== 'plan');

// Claude Code keeps one status file per process; the pid inside tells it from a leftover.
export function readStatus(file, pid) {
  if (!file) return null;
  try {
    const status = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number(status?.pid) === pid ? status : null;
  } catch {
    return null;
  }
}

// `shell`: the turn is over and a command it left in the background still runs. A place and a
// wait last as long as the turn, not as long as that command.
const RESTING = new Set(['idle', 'shell']);
const restingSince = (status) =>
  RESTING.has(status?.status) ? Number(status.statusUpdatedAt ?? status.updatedAt) || 0 : 0;

// The Claude Code process a hook belongs to: its parent, or the pid Claude Code exports when a
// shell stands in between. `born` tells it from a later process that got the same pid.
export function ownerOf(sessionId, env = process.env, parent = process.ppid) {
  const dir = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
  const file = (pid) => path.join(dir, `${pid}.json`);
  const candidates = [parent, Number(env.CLAUDE_PID)].filter(
    (pid) => Number.isInteger(pid) && pid > 1,
  );
  let pid = candidates.find((candidate) => readStatus(file(candidate), candidate)) ?? null;
  const statusFile = pid ? file(pid) : null;
  pid ??= candidates.slice(1).find((candidate) => isAlive(candidate)) ?? candidates[0] ?? null;
  return { pid, born: pid ? startTicks(pid) : null, statusFile, sessionId };
}

const kindOf = (born) => (/^\d+$/.test(String(born)) ? 'ticks' : 'text');
// Two start marks are compared only when they are of one kind: /proc gives ticks, `ps` a date.
const sameBirth = (a, b) =>
  a == null || b == null || kindOf(a) !== kindOf(b) || String(a) === String(b);

export const isMine = (ticket, owner) =>
  ticket.data.pid === owner.pid && sameBirth(ticket.data.born, owner.born);

// The time is read before the content: a ticket its owner touches in between then differs from
// what was seen, and nobody removes it on old news.
function readTicket(file, seq) {
  try {
    const { mtimeMs } = fs.statSync(file);
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!Number.isInteger(data?.pid) || !Array.isArray(data.sessions)) return null;
    return { seq, file, mtimeMs, raw, data };
  } catch {
    return null;
  }
}

function numbered(dir = TICKETS_DIR) {
  try {
    return fs
      .readdirSync(dir)
      .map((name) => ({ name, seq: Number(TICKET.exec(name)?.[1]) }))
      .filter((entry) => entry.seq > 0);
  } catch {
    return [];
  }
}

// Every ticket that can be read, the holder of the directory first. Needs no gate. `dir` is the
// folder of another directory's tickets, which are only read from here.
export function readQueue(dir = TICKETS_DIR) {
  return numbered(dir)
    .map(({ name, seq }) => readTicket(path.join(dir, name), seq))
    .filter(Boolean)
    .sort((a, b) => a.seq - b.seq);
}

export function inGate(work) {
  fs.mkdirSync(TICKETS_DIR, { recursive: true, mode: 0o700 });
  const done = gatedWait(GATE, work);
  if (!done) throw new Error('the gate of the session queue stayed busy');
  return done.value;
}

function replace(ticket, data) {
  const tmp = `${ticket.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, ticket.file);
  return readTicket(ticket.file, ticket.seq);
}

// Writes new data into a ticket; call it inside the gate. `keepTime` leaves the time of the
// owner's last work as it was: a note made for a ticket is no work of its owner.
export function rewrite(ticket, data, { keepTime = false } = {}) {
  const next = replace(ticket, data);
  return keepTime ? restoreTime(ticket) : next;
}

// Node 20 and 22 set a file time that reads a microsecond early. Rounded, the millisecond
// holds; cut off, a few notes moved the time of a ticket back by a millisecond or more.
function restoreTime(ticket) {
  const then = new Date(Math.round(ticket.mtimeMs));
  fs.utimesSync(ticket.file, then, then);
  return readTicket(ticket.file, ticket.seq);
}

// What a crashed writer left behind, and a ticket nobody can read, go once they have aged.
function sweep() {
  let names = [];
  try {
    names = fs.readdirSync(TICKETS_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(TICKETS_DIR, name);
    const seq = Number(TICKET.exec(name)?.[1]);
    if (seq > 0 && readTicket(file, seq)) continue;
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > GARBAGE_MS) fs.rmSync(file, { force: true });
    } catch {
      continue;
    }
  }
}

// The ticket appears under its number complete or not at all: a link fails when the number is
// taken, so two sessions never share one even if both got past the gate.
function create(owner, mode) {
  const data = {
    v: 1,
    pid: owner.pid,
    born: owner.born,
    statusFile: owner.statusFile,
    sessions: [owner.sessionId].filter(Boolean),
    mode,
    at: Date.now(),
  };
  let seq = Math.max(0, ...numbered().map((entry) => entry.seq)) + 1;
  for (let attempt = 0; ; attempt++, seq++) {
    const file = path.join(TICKETS_DIR, `${String(seq).padStart(8, '0')}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...data, seq }));
    try {
      fs.linkSync(tmp, file);
      return readTicket(file, seq);
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt >= 5) throw error;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}

const manifestFile = (id) => path.join(sessionDir(id), 'files.txt');

export function manifestSize(id) {
  try {
    return fs.statSync(manifestFile(id)).size;
  } catch {
    return 0;
  }
}

// The files a session recorded after `offset` bytes of its list. A list that is shorter than
// the offset was started anew, so all of it counts.
function filesAfter(id, offset) {
  try {
    const all = fs.readFileSync(manifestFile(id));
    const from = offset > all.length ? 0 : offset;
    return all.subarray(from).toString('utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// A worktree or clone below the root is a checkout of its own: its files are not this queue's.
export function nestedCheckout(rel, root = ROOT) {
  let dir = path.dirname(path.join(root, rel));
  for (; isUnderRoot(dir, root); dir = path.dirname(dir))
    if (fs.existsSync(path.join(dir, '.git'))) return true;
  return false;
}

// The path of a file inside this checkout, or null for a file that is none of its business.
export function ownPath(file, { cwd = ROOT } = {}) {
  const rel = toRepoPath(file, { cwd });
  return rel && !nestedCheckout(rel) ? rel : null;
}

// `offsets` maps a session id to the length its list of changed files had at some moment.
export function changedSince(offsets = {}) {
  const files = new Set();
  for (const [id, offset] of Object.entries(offsets)) {
    if (!isSessionId(id)) continue;
    for (const rel of filesAfter(id, Number(offset) || 0)) if (!nestedCheckout(rel)) files.add(rel);
  }
  return [...files];
}

// What the ticket's sessions changed since they took the directory. A ticket that never held
// it changed nothing: its calls were held back.
export const pendingFiles = (ticket) =>
  ticket.data.granted ? changedSince(ticket.data.since) : [];

// Notes that the owner is at work, under a new session id too (`/clear` starts one in the same
// process), and that a turn marked as ended goes on. `turn` names the message the call belongs to.
function refresh(mine, owner, mode, turn) {
  const data = { ...mine.data };
  let changed = false;
  // A new message opens a new list of files. A subagent may still run for the one before, and the
  // main thread makes its calls one by one: its next call ends the command that ran alone.
  if (turn && !turn.agent && (data.turn?.id !== turn.id || data.wide)) {
    if (data.turn?.id !== turn.id) {
      data.turn = { id: turn.id, files: [] };
      delete data.blocked;
    }
    delete data.wide;
    changed = true;
  }
  if (owner.sessionId && !data.sessions.includes(owner.sessionId)) {
    data.sessions = [...data.sessions, owner.sessionId];
    if (data.granted)
      data.since = { ...data.since, [owner.sessionId]: manifestSize(owner.sessionId) };
    changed = true;
  }
  if (data.closed) {
    delete data.closed;
    changed = true;
  }
  if (owner.statusFile && data.statusFile !== owner.statusFile) {
    data.statusFile = owner.statusFile;
    changed = true;
  }
  if (mode && data.mode !== mode) {
    data.mode = mode;
    changed = true;
  }
  if (changed) return replace(mine, data);
  const now = new Date();
  fs.utimesSync(mine.file, now, now);
  return readTicket(mine.file, mine.seq);
}

// From here on the ticket holds the directory: only what its sessions change after this moment
// has to be committed before the next one may start.
function grant(mine) {
  const since = {};
  for (const id of mine.data.sessions) since[id] = manifestSize(id);
  const data = { ...mine.data, granted: { at: Date.now() }, since };
  delete data.denied;
  return replace(mine, data);
}

function answers(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// What the hooks of a ticket wait for right now. A hook waits no longer than one slice, so an
// older entry is what a stopped hook left behind, even when its pid answers again.
export const liveWaits = ({ data }) =>
  Object.entries(data.waits ?? {})
    .filter(([pid, wait]) => Date.now() - wait.at < MAX_WAIT_MINUTES * 60_000 && answers(+pid))
    .map(([pid, wait]) => ({ pid, ...wait }));

// The waits of hooks that are gone without having taken their note off: the user stopped the
// call while it waited.
export const leftWaits = ({ data }) =>
  Object.entries(data.waits ?? {})
    .filter(([pid, wait]) => Date.now() - wait.at < MAX_WAIT_MINUTES * 60_000 && !answers(+pid))
    .map(([pid, wait]) => ({ pid, ...wait }));

// True when the owner's turn has ended after `at`. A stop that was sent back ends no turn, so
// the status file counts where there is one, and the mark of the Stop hook where there is none.
function endedSince({ data }, at) {
  const status = readStatus(data.statusFile, data.pid);
  if (!status?.status) return (data.closed ?? 0) > at;
  return restingSince(status) > at;
}

// True while a session waits to have the directory to itself, or runs the command it waited for.
function shut(ticket) {
  const { granted, wide, denied } = ticket.data;
  if (!granted) return false;
  if (liveWaits(ticket).some((wait) => wait.wide)) return true;
  const retry = denied?.wide && Date.now() - denied.at < WIDE_RETRY_MS ? denied.at : 0;
  const runs = wide && Date.now() - wide.at < WIDE_MS ? wide.at : 0;
  return Boolean(retry || runs) && !endedSince(ticket, Math.max(retry, runs));
}

// A ticket starts work among the first `lanes` of the queue, unless another keeps others out:
// one that got its place first may come later in the queue.
const mayStart = (queue, at, lanes) =>
  at >= 0 && at < lanes && !queue.some((ticket, index) => index !== at && shut(ticket));

// Finds this process's ticket, or makes one at the end of the queue, and notes that its owner
// is at work. Inside the gate, so two sessions never both come out as the first.
export function enter(owner, { mode = null, create: make = true, lanes = 1, turn = null } = {}) {
  return inGate(() => {
    let mine = readQueue().find((ticket) => isMine(ticket, owner)) ?? null;
    let created = false;
    if (!mine && make) {
      sweep();
      mine = create(owner, mode);
      created = true;
    }
    let grantedNow = false;
    if (mine) {
      mine = refresh(mine, owner, mode, turn) ?? mine;
      const waiting = readQueue();
      const at = waiting.findIndex((ticket) => ticket.seq === mine.seq);
      if (!mine.data.granted && mayStart(waiting, at, lanes)) {
        mine = grant(mine) ?? mine;
        grantedNow = true;
      }
    }
    const queue = readQueue();
    const lane = queue.slice(0, lanes).filter((ticket) => ticket.data.granted);
    const state = { mine, head: queue[0] ?? null, count: queue.length, created, grantedNow };
    return { ...state, lane: lane.map((ticket) => ticket.seq), lanes };
  });
}

// True when this process's ticket is one of those that work in the directory now.
export const holds = (state) =>
  Boolean(state.mine && (state.lane ?? [state.head?.seq]).includes(state.mine.seq));

// Removes a ticket only if it still is what the caller judged: an owner that came back to work
// in between has touched it.
export function removeIfSame(seen) {
  return inGate(() => {
    const now = readTicket(seen.file, seen.seq);
    if (!now || now.raw !== seen.raw || now.mtimeMs !== seen.mtimeMs) return false;
    fs.rmSync(seen.file, { force: true });
    return true;
  });
}

// Gone for certain, without the look at the process's birth that costs a `ps` run without /proc.
export const surelyGone = (ticket) =>
  ticket.mtimeMs < Date.now() - os.uptime() * 1000 - BOOT_SLACK_MS || !answers(ticket.data.pid);

// Takes the tickets of sessions that are gone for certain out of the queue, and returns the rest:
// nobody waits for a place while fewer sessions than places are here, so nobody else removes them.
export function clearGone(tickets) {
  const gone = new Set(tickets.filter(surelyGone));
  for (const ticket of gone) {
    try {
      removeIfSame(ticket);
    } catch {
      // A gate that stayed busy: the ticket goes at the next call.
    }
  }
  return gone.size ? tickets.filter((ticket) => !gone.has(ticket)) : tickets;
}

// Takes the ticket with this number out of the queue, whatever its state: the user's decision.
export function release(seq) {
  return inGate(() => {
    const ticket = readQueue().find((entry) => entry.seq === seq);
    if (ticket) fs.rmSync(ticket.file, { force: true });
    return ticket ?? null;
  });
}

export function leave(owner) {
  return inGate(() => {
    const mine = readQueue().find((ticket) => isMine(ticket, owner));
    if (mine) fs.rmSync(mine.file, { force: true });
    return Boolean(mine);
  });
}

// Writes fields into this process's ticket. `keepTime` leaves the time of the owner's last
// work as it was: a mark made when a turn ends is no work.
export function mark(owner, fields, { keepTime = false } = {}) {
  return inGate(() => {
    const mine = readQueue().find((ticket) => isMine(ticket, owner));
    if (!mine) return null;
    const next = replace(mine, { ...mine.data, ...fields });
    return keepTime ? restoreTime(mine) : next;
  });
}

// A waiting session keeps on its own ticket whom it waited for and from where their lists of
// changed files count, because their tickets are gone by the time it may start.
export function noteAhead(owner, head) {
  return inGate(() => {
    const mine = readQueue().find((ticket) => isMine(ticket, owner));
    if (!mine) return null;
    const seen = { ...mine.data.seen };
    for (const id of head.data.sessions) seen[id] ??= head.data.since?.[id] ?? manifestSize(id);
    const ahead = [...new Set([...(mine.data.ahead ?? []), labelOf(head)])];
    return replace(mine, { ...mine.data, seen, ahead });
  });
}

// A process that answers no signal is gone. Whether it is a zombie, or another process under
// the same pid, costs a `ps` run where there is no /proc: `memo` spaces those looks out.
export function ownerAlive(ticket, memo = null, everyMs = 0) {
  const { pid, born } = ticket.data;
  if (surelyGone(ticket)) return false;
  if (memo?.alivePid === pid && Date.now() - memo.aliveAt < everyMs) return true;
  const alive = isAlive(pid) && sameBirth(born, startTicks(pid));
  if (memo && alive) Object.assign(memo, { alivePid: pid, aliveAt: Date.now() });
  return alive;
}

// 'gone': no process behind the ticket. 'over': its turn has ended. 'open': it is at work or
// waits for the user. `watchedMs` is how long the caller has seen the ticket unchanged.
export function turnOf(ticket, { watchedMs = 0, watchMs = Infinity, memo, aliveEveryMs } = {}) {
  if (!ownerAlive(ticket, memo, aliveEveryMs)) return { state: 'gone', status: null };
  const status = readStatus(ticket.data.statusFile, ticket.data.pid);
  if (status?.status) {
    // A resting status older than the owner's last work is from before the turn that runs now.
    const over = restingSince(status) > ticket.mtimeMs;
    return { state: over ? 'over' : 'open', status };
  }
  // Without a status file only the Stop hook tells, and another hook may still keep the turn
  // going: its mark counts once the ticket stayed as it is for a while.
  const over = Boolean(ticket.data.closed) && watchedMs >= watchMs;
  return { state: over ? 'over' : 'open', status: null };
}

export function labelOf(ticket, status = readStatus(ticket.data.statusFile, ticket.data.pid)) {
  const id = ticket.data.sessions.at(-1)?.slice(0, 8);
  const tag = id ?? `pid ${ticket.data.pid}`;
  return status?.name ? `${status.name} (${tag})` : `session ${tag}`;
}

// Whether the ticket at the head may go: its process is gone, or its turn is over and, under
// "pushed", git holds all it changed. `memo` spaces out the questions to git between calls.
export function judgeHead(head, settings, memo = {}, ask = pendingWork) {
  const now = Date.now();
  if (memo.seq !== head.seq || memo.mtimeMs !== head.mtimeMs || memo.raw !== head.raw)
    Object.assign(memo, { seq: head.seq, mtimeMs: head.mtimeMs, raw: head.raw, since: now });
  const watch = { watchedMs: now - memo.since, watchMs: settings.watchMs };
  const turn = turnOf(head, { ...watch, memo, aliveEveryMs: settings.gitEveryMs });
  if (turn.state !== 'over') return { go: turn.state === 'gone', turn };
  if (settings.release !== 'pushed' || !GIT_ROOT) return { go: true, turn };
  const files = pendingFiles(head);
  if (!files.length) return { go: true, turn };
  if (memo.git && memo.gitSeq === head.seq && now - memo.gitAt < settings.gitEveryMs)
    return { go: false, turn, pending: memo.git };
  const sessions = head.data.sessions;
  const pending = ask(ROOT, files, { timeoutMs: memo.gitMs ?? GIT_MS, sessions });
  // Git that did not answer in time gets longer at the next question.
  memo.gitMs =
    pending.state === 'unknown' ? Math.min((memo.gitMs ?? GIT_MS) * 2, GIT_SLOW_MS) : GIT_MS;
  Object.assign(memo, { git: pending, gitSeq: head.seq, gitAt: Date.now() });
  // Git that fails cannot hold a queue: the files count as taken care of.
  return { go: pending.state === 'clear' || pending.state === 'error', turn, pending };
}

// True when `pid` runs somewhere below `ancestor`: a headless Claude that a session started
// from its own shell works on behalf of that session.
export function runsUnder(pid, ancestor, rows = psRows()) {
  const parents = new Map(rows.map((row) => [row.pid, row.ppid]));
  let at = parents.get(pid);
  for (let hops = 0; at > 1 && hops < 64; hops++) {
    if (at === ancestor) return true;
    at = parents.get(at);
  }
  return false;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until this process's ticket is among the first `settings.lanes` or the slice is over.
// It enters the gate only to change something, and a round that fails is tried again.
export async function waitForTurn(
  owner,
  settings,
  { mode = null, turn = null, sleep = pause, ask } = {},
) {
  const started = Date.now();
  const lanes = settings.lanes ?? 1;
  const memos = new Map();
  const noted = new Map();
  let held = null;
  let rounds = 0;
  for (;;) {
    try {
      const queue = readQueue();
      const mine = queue.find((ticket) => isMine(ticket, owner));
      const ahead = mine ? queue.slice(0, queue.indexOf(mine)) : [];
      if (ahead.length < lanes) {
        const state = enter(owner, { mode, lanes, turn });
        if (holds(state))
          return { outcome: 'granted', state, rounds, waitedMs: Date.now() - started };
      }
      const judged = [];
      for (const head of ahead.slice(0, lanes)) {
        if (!memos.has(head.seq)) memos.set(head.seq, {});
        const verdict = judgeHead(head, settings, memos.get(head.seq), ask);
        // The ticket behind a removed one is looked at right away.
        if (verdict.go && removeIfSame(head)) break;
        judged.push({ head, ...verdict });
      }
      if (judged.length < Math.min(ahead.length, lanes)) continue;
      // A free place that is not given: a session at work keeps the directory to itself.
      const alone = mine && ahead.length < lanes ? queue.filter(shut) : [];
      const inWay = [
        ...alone.map((head) => ({ head, turn: turnOf(head), alone: true })),
        ...judged.filter(({ head }) => !alone.includes(head)),
      ];
      if (inWay.length) {
        const place = { place: ahead.length + 1, count: queue.length };
        held = { ...inWay[0], ...place, others: inWay.slice(1) };
      }
      for (const { head } of judged) {
        if (noted.get(head.seq) === head.raw) continue;
        noteAhead(owner, head);
        noted.set(head.seq, head.raw);
      }
    } catch {
      // A queue that cannot be read or written this round is asked again in the next one.
    }
    const waitedMs = Date.now() - started;
    if (waitedMs >= settings.sliceMs) return { outcome: 'slice', held, rounds, waitedMs };
    if (rounds % 10 === 9 && !isAlive(owner.pid)) return { outcome: 'orphan', rounds, waitedMs };
    await sleep(settings.pollMs);
    rounds++;
  }
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function listed(files, shown = 8) {
  const more = files.length > shown ? ` and ${files.length - shown} more` : '';
  return `${files.slice(0, shown).join(', ')}${more}`;
}

// One clause on why the first ticket still holds the directory, for a message and for `ckit queue`.
export function whyHeld({ turn, pending, alone = false }) {
  if (turn.state === 'gone')
    return 'its process is gone; the next call of a session here removes it';
  if (alone) return 'keeps the directory to itself for a command';
  if (turn.state === 'open') {
    const status = turn.status?.status;
    if (status === 'waiting') return `waits for the user (${turn.status.waitingFor ?? 'a prompt'})`;
    if (RESTING.has(status)) return 'is starting a turn';
    return status && status !== 'busy' ? `is at work (${status})` : 'is at work';
  }
  if (pending?.state === 'pending') {
    const what =
      pending.kind === 'unpushed'
        ? `${count(pending.files.length, 'file')} it changed ${pending.files.length === 1 ? 'is' : 'are'} in a commit that no remote has yet`
        : `${count(pending.files.length, 'file')} it changed ${pending.files.length === 1 ? 'is' : 'are'} not committed`;
    return `is done, but ${what}: ${listed(pending.files)}`;
  }
  if (pending?.state === 'unknown')
    return 'is done; git has not said yet whether its files are committed';
  return 'is done; the next call of a waiting session lets it go';
}
