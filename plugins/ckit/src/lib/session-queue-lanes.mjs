// Two sessions in one directory: a call that changes files waits while the other's open turn
// holds one of them, a call that rewrites the whole tree until the other session has left.
import fs from 'node:fs';
import path from 'node:path';
import { QUEUE_DIR } from './root.mjs';
import { isAlive } from './scope.mjs';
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

// True when `other` waits for `mine` in return, so neither turn could end. The one that waits to
// be alone cannot move at all; between two that wait for files the older ticket goes first.
export const yields = (other, mine) =>
  liveWaits(other).some((wait) => wait.for === mine.seq && (wait.wide || mine.seq < other.seq));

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
export function tryPass(owner, want, judged = []) {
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
      if (open && blocks(other, want.claims).length && !yields(other, mine))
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

// Writes on this process's ticket whom its hook waits for, so the other side can see a wait in
// both directions, and from where the other's list of changed files counts.
function noteWait(owner, held, want) {
  setNotes(owner, (mine) => {
    const noted = mine.data.waits?.[process.pid];
    const files = held.files ?? [];
    if (noted?.for === held.ticket.seq && noted.files.join('\n') === files.join('\n')) return null;
    const wait = { for: held.ticket.seq, files, wide: Boolean(want.wide), at: Date.now() };
    const since = {};
    for (const id of held.ticket.data.sessions) since[id] = manifestSize(id);
    const label = labelOf(held.ticket, held.turn.status);
    // The first wait for these files counts: the call comes back after every slice.
    const known = mine.data.blocked && settles(mine.data.blocked, want) ? mine.data.blocked : null;
    const blocked = known ?? { at: Date.now(), label, since, files, wide: wait.wide };
    return { ...mine.data, waits: { ...stillWaiting(mine), [process.pid]: wait }, blocked };
  });
}

function endWait(owner) {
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
      const mutual = inWay.filter((entry) => yields(entry.ticket, mine));
      if (!inWay.length || (!want.wide && mutual.length === inWay.length)) {
        const note = mine.data.blocked;
        const blocked = note && settles(note, want) ? note : null;
        const result = tryPass(owner, want, judged);
        if (result.mine)
          return out('pass', { mine: result.mine, yielded: mutual[0] ?? null, blocked });
        if (result.lost) return out('lost');
      } else {
        [held] = inWay;
        // Both want the directory to themselves and neither turn can end: the later one gives in.
        const both = liveWaits(held.ticket).some((wait) => wait.for === mine.seq && wait.wide);
        if (want.wide && both && mine.seq > held.ticket.seq) {
          endWait(owner);
          return out('stuck', { held });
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
    if (inWay.length) quietly(() => noteWait(owner, held, want));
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
