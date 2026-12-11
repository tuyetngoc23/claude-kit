// Sessions side by side in one directory: a call that changes files waits while another open turn
// holds one of them, a call that rewrites the whole tree until the other sessions have left.
import fs from 'node:fs';
import path from 'node:path';
import { QUEUE_DIR } from './root.mjs';
import { isAlive } from './scope.mjs';
import { farQueues } from './session-queue-across.mjs';
import {
  inGate,
  isMine,
  judgeHead,
  labelOf,
  liveWaits,
  manifestSize,
  readQueue,
  removeIfSame,
  rewrite,
} from './session-queue.mjs';

export const NOTES_DIR = path.join(QUEUE_DIR, 'notes');
const NOTE_TTL_MS = 24 * 3_600_000;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A note that cannot be written this round is written in the next one, or counts for nothing.
const quietly = (work) => {
  try {
    work();
  } catch {
    return;
  }
};
// A call on files asks only whether the other turn is over: what is left to commit there is
// git's to tell, and the call would pay for that question every time.
const unasked = (root, files) => ({ state: 'pending', kind: 'uncommitted', files });

// A directory stands for every file below it.
export const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

// The files of the ticket's turn that a call with these claims would change as well.
export const blocks = (ticket, claims) =>
  (ticket.data.turn?.files ?? []).filter((file) => claims.some((claim) => overlaps(file, claim)));

export const waitsAlone = (ticket) => liveWaits(ticket).some((wait) => wait.wide);
const waitedFor = (ticket) => liveWaits(ticket).flatMap((wait) => [wait.for, ...(wait.also ?? [])]);
// True when a hook of `ticket` waits for `mine` itself, not for one that waits for it in turn.
export const waitsFor = (ticket, mine) =>
  waitsAlone(ticket) || waitedFor(ticket).includes(mine.seq);

const once = (make) => {
  let made = null;
  return () => (made ??= make());
};
const sameOwner = (a, b) => isMine(a, { pid: b.data.pid, born: b.data.born });

// A ring of waits that leads through the queue of another clone: a session holds files in one
// clone while its hook waits in another. `lists` are the tickets of the other queues.
function ringAcross(other, mine, queue, lists) {
  const here = queue.includes(mine) ? queue : [...queue, mine];
  const all = [here, ...lists].flatMap((list) => list.map((ticket) => ({ ticket, list })));
  const ofOwner = (one) => all.filter((entry) => sameOwner(entry.ticket, one));
  const away = (one) => ofOwner(one).some((entry) => entry.list !== here);
  // No ring leaves a queue whose sessions hold no ticket in another one.
  if (!here.some(away)) return false;
  const first = (one) => Math.min(...ofOwner(one).map((entry) => entry.ticket.data.at ?? 0));
  // A number orders the tickets of one queue only: between queues the session whose first
  // ticket is the oldest goes first.
  const goesFirst = (one, list) => {
    if (list === here && !away(one) && !away(mine)) return one.seq < mine.seq;
    const [a, b] = [first(one), first(mine)];
    return a === b ? one.data.pid < mine.data.pid : a < b;
  };
  const seen = new Set();
  const leadsBack = (ticket, list, crossed) => {
    const key = `${ticket.data.pid} ${crossed}`;
    if (seen.has(key) || goesFirst(ticket, list)) return false;
    seen.add(key);
    return ofOwner(ticket).some(({ ticket: held, list: where }) => {
      const far = crossed || where !== here;
      return waitedFor(held).some((seq) => {
        const next = where.find((entry) => entry.seq === seq);
        if (!next) return false;
        // A ring inside this queue is settled by the numbers of its tickets, not here.
        if (sameOwner(next, mine)) return far;
        return Boolean(next.data.granted) && !waitsAlone(next) && leadsBack(next, where, far);
      });
    });
  };
  return leadsBack(other, here, false);
}

// True when the turn of `other` cannot end before `mine` goes on, so `mine` passes its files. One
// that waits to be alone cannot move at all; in a ring of waits for files the oldest goes first.
export function yields(other, mine, queue = [other], far = null) {
  if (waitsAlone(other)) return true;
  const seen = new Set();
  const leadsBack = (ticket) => {
    // An older ticket on the way goes first itself.
    if (ticket.seq < mine.seq || seen.has(ticket.seq)) return false;
    seen.add(ticket.seq);
    return waitedFor(ticket).some((seq) => {
      if (seq === mine.seq) return true;
      const next = queue.find((entry) => entry.seq === seq);
      // Whoever waits for one that waits to be alone passes it, so that wait holds up nobody.
      return Boolean(next?.data.granted) && !waitsAlone(next) && leadsBack(next);
    });
  };
  // `far`: the tickets of the other queues, read only when no ring in this queue was found.
  return leadsBack(other) || Boolean(far && ringAcross(other, mine, queue, far()));
}

const others = (queue, mine) =>
  queue.filter((ticket) => ticket.data.granted && ticket.seq !== mine.seq);

const stillWaiting = (ticket) =>
  Object.fromEntries(liveWaits(ticket).map(({ pid, ...wait }) => [pid, wait]));

// The ticket's data once the call has passed: its files belong to the open turn, each with the
// time it was let through, and the notes of the wait that led here are gone.
function passed(mine, want) {
  const turn = mine.data.turn ?? { id: want.turn?.id ?? 'turn', files: [] };
  const files = [...new Set([...turn.files, ...want.claims])];
  const times = { ...turn.times };
  for (const file of want.claims) times[file] = Date.now();
  const data = { ...mine.data, turn: { ...turn, files, times }, waits: stillWaiting(mine) };
  delete data.waits[process.pid];
  if (want.wide) data.wide = { at: Date.now() };
  for (const note of ['denied', 'blocked'])
    if (data[note] && settles(data[note], want)) delete data[note];
  return data;
}

// A note of a wait is settled by the call it was made for: the same files, or a command of its
// kind. One without `wide` is from the wait for a place, which any call that passes ends.
export function settles(note, want) {
  if (!('wide' in note)) return true;
  if (note.wide) return Boolean(want.wide);
  return (
    !want.wide && (note.files ?? []).some((file) => want.claims.some((c) => overlaps(file, c)))
  );
}

// One look inside the gate, so two hooks never both pass for one file. `judged` is what was
// found out about the other tickets beforehand, where a slow answer holds nobody up.
export function tryPass(owner, want, judged = [], far = null) {
  return inGate(() => {
    const queue = readQueue();
    const mine = queue.find((ticket) => isMine(ticket, owner));
    if (!mine?.data.granted) return { lost: true };
    for (const other of others(queue, mine)) {
      if (want.wide) return { blocked: other };
      const seen = judged.find((entry) => entry.ticket.seq === other.seq);
      if (!seen) return { again: true };
      const open = seen.turn.state === 'open';
      // A turn counts as over only while its ticket is what was judged: its owner may be back.
      const same = seen.ticket.raw === other.raw && seen.ticket.mtimeMs === other.mtimeMs;
      if (!open && !same) return { again: true };
      if (open && blocks(other, want.claims).length && !yields(other, mine, queue, far))
        return { blocked: other };
    }
    return { mine: rewrite(mine, passed(mine, want)) };
  });
}

// Adds files to the open turn of a ticket without a look at the others: for what a command has
// already changed, and for a session the user attends to. `seq` or `owner` names the ticket.
export function claim({ seq = null, owner = null }, files, turn = null) {
  if (!files.length) return null;
  return inGate(() => {
    const mine = readQueue().find((ticket) => (owner ? isMine(ticket, owner) : ticket.seq === seq));
    if (!mine) return null;
    const open = mine.data.turn ?? { id: turn?.id ?? 'turn', files: [] };
    const all = [...new Set([...open.files, ...files])];
    if (all.length === open.files.length && mine.data.turn) return mine;
    return rewrite(mine, { ...mine.data, turn: { ...open, files: all } }, { keepTime: true });
  });
}

function setNotes(owner, change) {
  return inGate(() => {
    const mine = readQueue().find((ticket) => isMine(ticket, owner));
    const data = mine && change(mine);
    return data ? rewrite(mine, data, { keepTime: true }) : null;
  });
}

// Writes on this process's ticket whom its hook waits for, so the other sides can see a wait in
// both directions, and from where their lists of changed files count. `inWay` is never empty.
function noteWait(owner, inWay, want) {
  const [held, ...rest] = inWay;
  setNotes(owner, (mine) => {
    const noted = mine.data.waits?.[process.pid];
    const files = [...new Set(inWay.flatMap((entry) => entry.files ?? []))];
    const also = rest.map((entry) => entry.ticket.seq);
    const same = noted?.for === held.ticket.seq && String(noted.also ?? []) === String(also);
    if (same && noted.files.join('\n') === files.join('\n')) return null;
    const wait = { for: held.ticket.seq, files, wide: Boolean(want.wide), at: Date.now() };
    if (also.length) wait.also = also;
    const since = {};
    for (const { ticket } of inWay)
      for (const id of ticket.data.sessions) since[id] = manifestSize(id);
    const label = inWay.map(({ ticket, turn }) => labelOf(ticket, turn.status)).join(' and ');
    // The first wait for these files counts: the call comes back after every slice.
    const known = mine.data.blocked && settles(mine.data.blocked, want) ? mine.data.blocked : null;
    const blocked = known ?? { at: Date.now(), label, since, files, wide: wait.wide };
    return { ...mine.data, waits: { ...stillWaiting(mine), [process.pid]: wait }, blocked };
  });
}

// Takes the waits of hooks that are gone off the ticket, once the session was told of them.
export function dropLeft(owner) {
  setNotes(owner, (mine) => ({ ...mine.data, waits: stillWaiting(mine) }));
}

export function endWait(owner) {
  setNotes(owner, (mine) => {
    if (!mine.data.waits?.[process.pid]) return null;
    const waits = stillWaiting(mine);
    delete waits[process.pid];
    return { ...mine.data, waits };
  });
}

// Waits until the call may pass or the slice is over: 'pass' (`yielded` when the other side
// waited in return), 'slice', 'stuck' (both want to be alone), 'lost' (no place here), 'orphan'.
export async function waitToPass(owner, settings, want, { sleep = pause, ask } = {}) {
  const started = Date.now();
  const memos = new Map();
  let held = null;
  let rounds = 0;
  const out = (outcome, extra = {}) => {
    const waitedMs = Date.now() - started;
    return { outcome, rounds, waitedMs, ...extra };
  };
  for (;;) {
    let inWay = [];
    try {
      const queue = readQueue();
      const mine = queue.find((ticket) => isMine(ticket, owner));
      if (!mine?.data.granted) return out('lost');
      const judged = [];
      const beside = others(queue, mine);
      for (const ticket of beside) {
        if (!memos.has(ticket.seq)) memos.set(ticket.seq, {});
        const git = want.wide ? ask : unasked;
        const verdict = judgeHead(ticket, settings, memos.get(ticket.seq), git);
        // A session that is done and has nothing left to commit gives its place up here.
        if (verdict.go && removeIfSame(ticket)) break;
        judged.push({ ticket, ...verdict, files: want.wide ? [] : blocks(ticket, want.claims) });
      }
      if (judged.length < beside.length) continue;
      inWay = judged.filter(
        (entry) => want.wide || (entry.turn.state === 'open' && entry.files.length),
      );
      // One look at the other queues in a round, and none where nothing is in the way.
      const far = once(farQueues);
      const mutual = inWay.filter((entry) => yields(entry.ticket, mine, queue, far));
      if (!inWay.length || (!want.wide && mutual.length === inWay.length)) {
        const note = mine.data.blocked;
        const blocked = note && settles(note, want) ? note : null;
        const result = tryPass(owner, want, judged, far);
        // `ring`: that session waits for this one through others, not by a wait of its own.
        const yielded = mutual[0] && { ...mutual[0], ring: !waitsFor(mutual[0].ticket, mine) };
        if (result.mine)
          return out('pass', { mine: result.mine, yielded: yielded ?? null, blocked });
        if (result.lost) return out('lost');
      } else {
        held = { ...inWay[0], others: inWay.slice(1) };
        // Several want the directory to themselves and no turn can end: only the oldest waits on.
        const older = inWay.find(({ ticket }) => ticket.seq < mine.seq && waitsAlone(ticket));
        if (want.wide && older) {
          endWait(owner);
          return out('stuck', { held: older });
        }
      }
    } catch {
      // A queue that cannot be read or written this round is asked again in the next one.
      inWay = [];
    }
    const outcome = Date.now() - started >= settings.sliceMs ? 'slice' : null;
    if (outcome || (rounds % 10 === 9 && !isAlive(owner.pid))) {
      quietly(() => endWait(owner));
      return out(outcome ?? 'orphan', { held });
    }
    // Only a hook that stays writes its wait: the other side reads it as "waits right now".
    if (inWay.length) quietly(() => noteWait(owner, inWay, want));
    await sleep(settings.pollMs);
    rounds++;
  }
}

// A line for the session behind another ticket, read at its next call. One file per note, so
// nobody rewrites what another process is reading.
export function leaveNote(pid, text) {
  const dir = path.join(NOTES_DIR, String(pid));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${Date.now()}-${process.pid}.txt`);
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

// The notes left for this process, oldest first; each is handed out once.
export function takeNotes(pid) {
  const dir = path.join(NOTES_DIR, String(pid));
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.txt'));
  } catch {
    return [];
  }
  const texts = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    try {
      const fresh = Date.now() - fs.statSync(file).mtimeMs < NOTE_TTL_MS;
      const text = fs.readFileSync(file, 'utf8');
      fs.rmSync(file, { force: true });
      if (fresh && text) texts.push(text);
    } catch {
      continue;
    }
  }
  return texts;
}
