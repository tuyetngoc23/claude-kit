// The session queue with sessionQueue.sideBySide above 1, loaded by session-queue-handler.mjs in
// place of its own flow: a call waits only for a file that another session's open turn holds.
import fs from 'node:fs';
import path from 'node:path';
import { GIT_ROOT, QUEUE_DIR, ROOT } from '../src/lib/root.mjs';
import { emit, HERE, IN_DIR, pause } from './hook-output.mjs';
import {
  afterWait,
  gaveUp,
  guardSays,
  dropLabel,
  KEEP_WAITING,
  tellFirstMs,
  withLabel,
} from './session-queue-handler.mjs';
import * as text from './session-queue-text.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const STOP_GIT_MS = 5000;

const print = emit;
const tell = (fields) => print({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
const deny = (reason) => tell({ permissionDecision: 'deny', permissionDecisionReason: reason });
const ask = (reason) => tell({ permissionDecision: 'ask', permissionDecisionReason: reason });
const working = (tickets, mine) =>
  tickets.filter((ticket) => ticket.data.granted && ticket.seq !== mine?.seq);
// A session in the way as it was judged, with the further ones behind it.
const allOf = (held) => (held ? [held, ...(held.others ?? [])] : []);
const nameOf = (queue, entry) => queue.labelOf(entry.ticket, entry.turn.status);

export async function run(input, ctx) {
  if (input.hook_event_name === 'PreToolUse') return before(input, ctx);
  // A subagent's stop is not the end of the session's turn.
  if (!input.agent_id) return turnEnd(input, ctx);
}

async function before(input, ctx, again = false) {
  const { env, settings, queue, owner } = ctx;
  const tool = input.tool_name;
  if (!EDIT_TOOLS.has(tool) && !SHELL_TOOLS.has(tool)) return;
  if (!again) await dropLeft(input, owner);
  const mode = input.permission_mode;
  const takes = queue.takesPart(mode, settings, env);
  const tickets = queue.clearGone(queue.readQueue());
  const mine = tickets.find((ticket) => queue.isMine(ticket, owner));
  if (!mine && !takes) return;
  await dropLabel(ctx, mine);
  const { classify } = await import('../src/lib/session-queue-class.mjs');
  const about = { cwd: input.cwd || ROOT, sessionId: owner.sessionId };
  const call = classify(tool, input.tool_input, about);
  const turn = { id: input.prompt_id ?? 'turn', agent: Boolean(input.agent_id) };
  const entry = { mode, lanes: settings.lanes, turn };
  const round = { call, turn, takes, again };
  if (mine?.data.granted) {
    const state = queue.enter(owner, { ...entry, create: false });
    if (queue.holds(state)) return atWork(input, ctx, state, round);
  }
  if (!takes) {
    // A session the user attends to again gives up its place and runs.
    if (mine) queue.leave(owner);
    return;
  }
  if (call.kind === 'look') return;
  // A Claude started from the shell of a session at work here works for that session.
  if (!mine && working(tickets).some((ticket) => queue.runsUnder(owner.pid, ticket.data.pid)))
    return;
  let state = queue.enter(owner, entry);
  let held = null;
  if (!queue.holds(state)) {
    // Tickets of sessions that are done or gone are cleared before anything is held back.
    const quick = await queue.waitForTurn(owner, { ...settings, sliceMs: 0 }, entry);
    if (quick.outcome === 'granted') state = { ...quick.state, created: state.created };
    held = quick.held ?? null;
  }
  if (queue.holds(state)) return atWork(input, ctx, state, round);
  return forPlace(input, ctx, state, held, round);
}

// No place among the sessions at work yet: the call waits for one, like a turn in the queue.
async function forPlace(input, ctx, state, held, round) {
  const { settings, queue, owner } = ctx;
  // What the session guard refuses anyway is not worth a wait, nor a place in the queue; what
  // it asks the user is asked now, and runs with their yes.
  const says = await guardSays(input, ctx);
  if (says) {
    if (state.created) queue.leave(owner);
    const who = holders(queue, held) || `other sessions work ${HERE}`;
    const many = working(queue.readQueue()).length > 1;
    if (says.ask) {
      await watchCall(input, owner, round.call, null, true);
      ask(text.askNow(says.ask, who, round.call.kind === 'wide', many));
    }
    return;
  }
  const answer = (found) => deny(text.placeWait(holders(queue, found), found, pushed(settings)));
  if (sticky(state.mine, settings)) return answer(held);
  const entry = { mode: input.permission_mode, turn: round.turn };
  const first = tellFirstMs(input, state.mine, ctx);
  const note = () => ({ denied: { at: Date.now(), prompt: input.prompt_id ?? null } });
  const tellNow = (found) => {
    queue.mark(owner, { ...note(), waitTold: input.prompt_id ?? 'turn' });
    const who = holders(queue, found) || `other sessions work ${HERE}`;
    deny(text.tellFirst(`for a place ${IN_DIR}`, who, settings.sliceMs));
  };
  // Nobody ahead is at work: a place comes free by a commit and a push or by the user's word,
  // not by a short wait, so the user hears of it at once.
  if (first && atRest(held)) return tellNow(held);
  const slice = first ? { ...settings, sliceMs: first } : settings;
  const ahead = allOf(held).map((found) => found.head);
  const wait = () => queue.waitForTurn(owner, slice, { ...entry, sleep: pause });
  const waited = await withLabel(ctx, ahead, wait);
  if (waited.outcome === 'granted')
    return atWork(input, ctx, waited.state, { ...round, rounds: waited.rounds });
  // Nobody is left to hear the answer of a hook whose Claude process has ended.
  if (waited.outcome === 'orphan') return;
  if (first) return tellNow(waited.held ?? held);
  queue.mark(owner, note());
  answer(waited.held ?? held);
}

const atRest = (held) =>
  allOf(held).length > 0 && allOf(held).every((entry) => entry.turn.state === 'over');

// Who holds up a call of a session at work, in one clause for the user.
function inTheWay(queue, held, wide) {
  const all = allOf(held);
  if (!all.length) return `another session works ${HERE}`;
  const changed = (entry) =>
    wide ? '' : ` and changed ${queue.listed(entry.files)} in the turn it is in`;
  return all
    .map((entry) => `${nameOf(queue, entry)} ${queue.whyHeld(entry)}${changed(entry)}`)
    .join('; ');
}

const pushed = (settings) => settings.release === 'pushed' && Boolean(GIT_ROOT);

const holders = (queue, held) =>
  [held, ...(held?.others ?? [])]
    .filter(Boolean)
    .map((entry) => `${queue.labelOf(entry.head, entry.turn.status)} ${queue.whyHeld(entry)}`)
    .join('; ');

// Calls of one message come one after the other: the ones behind a call that was sent back go
// back at once, or the model would hear of the first only after a wait for each.
function sticky(mine, settings) {
  const started = Math.min(Date.now(), performance.timeOrigin);
  const denied = mine.data.denied;
  return Boolean(denied) && started - denied.at < settings.stickyMs;
}

// This session is one of those at work here. A call that changes files passes when no other
// open turn holds one of them; one that needs the directory to itself when it is alone.
async function atWork(input, ctx, state, round) {
  const { settings, queue, owner } = ctx;
  const { call, turn, takes } = round;
  const lanes = await import('../src/lib/session-queue-lanes.mjs');
  const said = lanes.takeNotes(owner.pid).map(text.naming);
  if (queue.leftWaits(state.mine).length) {
    // A hook the user stopped left its wait behind: the session hears once what it waited for.
    if (state.mine.data.blocked) said.push(text.stoppedWait(state.mine.data.blocked));
    lanes.dropLeft(owner);
  }
  const fresh = state.grantedNow && state.mine.data.ahead?.length > 0;
  // After a wait, in this call or in one that was sent back, what was judged then is out of date.
  let waited = fresh || (round.rounds ?? 0) > 0;
  let mine = state.mine;
  const out = (stricter = null) => {
    const context = said.length ? { additionalContext: said.join('\n') } : {};
    const verdict = stricter
      ? { permissionDecision: stricter.decision, permissionDecisionReason: stricter.reason }
      : {};
    if (said.length || stricter) tell({ ...context, ...verdict });
  };
  if (call.kind === 'look') {
    notes(input, ctx, mine, said, fresh);
    return out();
  }
  if (!takes) {
    // A session the user attends to never waits; what it changes still counts for its turn.
    lanes.claim({ owner }, call.claims, turn);
    await handOver(owner.sessionId, call.claims);
    return out();
  }
  if (call.kind !== 'other') {
    const want = { claims: call.claims, wide: call.kind === 'wide', turn };
    let passed = await lanes.waitToPass(owner, { ...settings, sliceMs: 0 }, want);
    if (passed.outcome === 'slice') {
      const says = await guardSays(input, ctx);
      if (says?.deny) return out();
      if (says?.ask) {
        // The user answers for this call, as for one of a session they attend to.
        const inWay = allOf(passed.held);
        const who = inWay.length
          ? inWay.map((entry) => `${nameOf(queue, entry)} ${queue.whyHeld(entry)}`).join('; ')
          : `another session works ${HERE}`;
        lanes.claim({ owner }, call.claims, turn);
        await handOver(owner.sessionId, call.claims);
        notes(input, ctx, mine, said, fresh);
        await watchCall(input, owner, call, mine.seq, true);
        const reason = text.askNow(says.ask, who, want.wide, inWay.length > 1);
        return out({ decision: 'ask', reason });
      }
      const answer = (held) => {
        const who = held ? nameOf(queue, held) : 'another session';
        const waits = want.wide ? text.wideWait : text.fileWait;
        const more = allOf(held).slice(1);
        deny(
          waits(
            who,
            held ?? { turn: { state: 'open' }, files: call.claims },
            more.map((entry) => ({ who: nameOf(queue, entry), held: entry })),
          ),
        );
      };
      if (sticky(mine, settings)) return answer(passed.held);
      const first = passed.held;
      const short = tellFirstMs(input, mine, ctx);
      const slice = short ? { ...settings, sliceMs: short } : settings;
      const ahead = allOf(first).map((found) => found.ticket);
      const wait = () => lanes.waitToPass(owner, slice, want, { sleep: pause });
      passed = await withLabel(ctx, ahead, wait);
      if (passed.outcome === 'slice') {
        const held = passed.held ?? first;
        const note = { at: Date.now(), prompt: input.prompt_id ?? null, wide: want.wide };
        const denied = { ...note, files: held?.files ?? call.claims };
        if (!short) {
          queue.mark(owner, { denied });
          return answer(held);
        }
        queue.mark(owner, { denied, waitTold: input.prompt_id ?? 'turn' });
        const what = want.wide
          ? `until this session is alone ${HERE}, because the command changes the branch or the whole working tree`
          : 'for the end of another turn';
        return deny(text.tellFirst(what, inTheWay(queue, held, want.wide), settings.sliceMs));
      }
    }
    if (passed.outcome === 'orphan') return;
    if (passed.outcome === 'stuck')
      return deny(text.stuck(queue.labelOf(passed.held.ticket, passed.held.turn.status)));
    // The user took this session out of the queue in the meantime: it joins again at the end.
    if (passed.outcome === 'lost') return round.again ? out() : before(input, ctx, true);
    mine = passed.mine;
    waited ||= passed.rounds > 0 || Boolean(passed.blocked);
    if (passed.yielded) {
      const who = queue.labelOf(passed.yielded.ticket, passed.yielded.turn.status);
      said.push(text.yielded(who, passed.yielded.files, passed.yielded.ring));
    } else if (passed.blocked) {
      const { at, label: who, since, files: held = [] } = passed.blocked;
      const files = [...new Set([...held, ...queue.changedSince(since)])];
      said.push(text.afterFileWait({ waitedMs: Date.now() - at, who, files }));
    }
  }
  notes(input, ctx, mine, said, fresh);
  // After the wait, not before it: what another session changed until now is its own part.
  if (call.kind === 'files') await handOver(owner.sessionId, call.claims);
  const beside = working(queue.clearGone(queue.readQueue()), mine);
  if (call.kind === 'wide' || beside.length) await watchCall(input, owner, call, mine.seq);
  // The session guard judged this call when it was made; the wait may have overtaken that.
  out(waited ? await afterWait(input, owner).catch(() => null) : null);
}

// Notes the tree before a command that may change more than its line names, and puts a mark on
// one that changes the branch or the whole tree. `asked`: it runs on the user's yes.
async function watchCall(input, owner, call, seq, asked = false) {
  try {
    if (call.kind !== 'wide' && !call.watch) return;
    const watch = await import('../src/lib/session-queue-watch.mjs');
    const line = input.tool_input?.command ?? '';
    const about = { sessionId: owner.sessionId, seq, wide: call.kind === 'wide', line };
    watch.openWatch(input.tool_use_id, { ...about, agent: input.agent_id ?? null, asked });
  } catch {
    // Without a watch the files that the line names are recorded all the same.
  }
}

// A call that never came to its end left its watch behind: the user said no to it, or stopped
// it. It goes at the next call of its thread and when the turn ends, with nothing compared.
async function dropLeft(input, owner) {
  try {
    const left = fs.readdirSync(path.join(QUEUE_DIR, 'watch'));
    if (!left.some((name) => name.endsWith('.json'))) return;
    const { dropWatches } = await import('../src/lib/session-queue-watch.mjs');
    dropWatches(owner.sessionId, { agent: input.agent_id ?? null, keep: input.tool_use_id });
  } catch {
    return;
  }
}

// What a session at work is told without having asked: once after it got its place, and once
// in a turn who works beside it and that others wait for a place.
function notes(input, { settings, queue, owner }, mine, said, fresh) {
  const tickets = queue.clearGone(queue.readQueue());
  const beside = working(tickets, mine);
  const names = (list) => list.map((ticket) => queue.labelOf(ticket));
  if (fresh) {
    const { at, ahead, seen } = mine.data;
    const waited = { waitedMs: Date.now() - at, ahead, files: queue.changedSince(seen) };
    said.push(text.placed({ ...waited, beside: text.series(names(beside)) }));
  }
  if (input.agent_id) return;
  const waiting = tickets.filter((ticket) => !ticket.data.granted).length;
  const about = pushed(settings) ? waiting : 0;
  if (!beside.length && !about) return;
  const prompt = input.prompt_id ?? 'turn';
  const told = mine.data.told?.prompt === prompt ? mine.data.told : { seqs: [], waiters: false };
  const arrived = beside.filter((ticket) => !told.seqs.includes(ticket.seq));
  const waiters = about > 0 && !told.waiters;
  if (!arrived.length && !waiters) return;
  const seqs = [...told.seqs, ...arrived.map((ticket) => ticket.seq)];
  queue.mark(owner, { told: { prompt, seqs, waiters: told.waiters || waiters } });
  // The whole note while none of those beside was named in this turn, one line for a newcomer.
  const whole = arrived.length === beside.length;
  if (arrived.length)
    said.push(whole ? text.sideNote(names(beside)) : text.alsoBeside(names(arrived)));
  if (waiters) said.push(text.waitersNote(waiting));
}

// A file that several sessions changed has a ledger of who changed which part: `ckit stage` reads
// it. `changed` are the files of a change that has already happened, as the watch saw them.
async function handOver(sessionId, rels, changed = null) {
  try {
    if (!sessionId || !(changed ?? rels).length) return;
    const { AS_COMMITTED, handOverAll } = await import('../src/lib/ledger.mjs');
    if (!changed) return handOverAll(sessionId, rels);
    // Without a copy, a file that was changed before the command held nobody knows what. Nor
    // does a copy tell for a file that the command of another session changed before this ended.
    const was = ({ copy, wasDirty, joint }) =>
      joint && !joint.first ? null : (copy ?? (wasDirty ? null : AS_COMMITTED));
    const before = Object.fromEntries(changed.map((file) => [file.rel, was(file)]));
    handOverAll(sessionId, Object.keys(before), before);
  } catch {
    return;
  }
}

async function turnEnd(input, { settings, queue, owner }) {
  await dropLeft(input, owner);
  const tickets = queue.clearGone(queue.readQueue());
  const mine = tickets.find((ticket) => queue.isMine(ticket, owner));
  if (!mine) return;
  const stops = { closed: Date.now(), closedBefore: mine.data.closed ?? 0 };
  queue.mark(owner, stops, { keepTime: true });
  if (input.hook_event_name !== 'Stop') return;
  if (gaveUp(input, mine, tickets[0], { lanes: settings.lanes })) {
    const beside = working(tickets, mine).length;
    return print({
      decision: 'block',
      reason: mine.data.granted ? text.keepCall(beside) : KEEP_WAITING,
    });
  }
  const waiting = tickets.filter((ticket) => !ticket.data.granted).length;
  if (!mine.data.granted || !waiting || !pushed(settings)) return;
  const files = queue.pendingFiles(mine);
  if (!files.length) return;
  const { pendingWork } = await import('../src/lib/session-queue-git.mjs');
  const about = { timeoutMs: STOP_GIT_MS, sessions: mine.data.sessions };
  const pending = pendingWork(ROOT, files, about);
  if (pending.state !== 'pending') return;
  const shared = await sharedAmong(owner.sessionId, pending.files);
  // For the user, not for Claude: whether to commit is theirs to decide.
  print({ systemMessage: text.waitersLeft(waiting, pending, shared) });
}

// The files among `files` in which another session has uncommitted changes as well.
async function sharedAmong(sessionId, files) {
  try {
    const { mixedFor } = await import('../src/lib/ledger.mjs');
    const mixed = new Set(mixedFor(sessionId).map((entry) => entry.rel));
    return files.filter((rel) => mixed.has(rel));
  } catch {
    return [];
  }
}

// A file that the commands of two sessions changed at the same time gets one part of both in
// its ledger, once it is recorded: `ckit stage` then leaves it to the user.
async function shareParts(sessionId, joint) {
  if (!joint.length) return;
  const ledger = await import('../src/lib/ledger.mjs').catch(() => null);
  for (const { rel, joint: found } of ledger ? joint : []) {
    try {
      if (!ledger.read(rel)) ledger.open(rel, sessionId, [], null);
      for (const id of found.with) ledger.handOver(rel, id, { before: null });
    } catch {
      continue;
    }
  }
}

// After a shell command the queue watched: the files it changed beyond those its line names, a
// line for Claude where another session is concerned, and `settle` to run once they are recorded.
export async function afterShell(toolUseId, sessionId) {
  const { closeWatch } = await import('../src/lib/session-queue-watch.mjs');
  const seen = closeWatch(toolUseId, sessionId);
  try {
    await handOver(sessionId, [], seen.files);
    const joint = seen.files.filter((file) => file.joint);
    const quiet = !seen.touched.length && !joint.length && !seen.wide?.asked;
    if (quiet) return { rels: seen.rels, shared: [], context: '' };
    const queue = await import('../src/lib/session-queue.mjs');
    const { leaveNote } = await import('../src/lib/session-queue-lanes.mjs');
    const tickets = queue.readQueue();
    const mine = tickets.find((ticket) => ticket.data.sessions.includes(sessionId));
    const me = mine ? queue.labelOf(mine) : `session ${sessionId.slice(0, 8)}`;
    // The sessions beside a command that ran on the user's yes did not see it coming.
    if (seen.wide?.asked)
      for (const ticket of working(tickets, mine)) leaveNote(ticket.data.pid, text.wideRan(me));
    const groups = new Map();
    for (const { rel, owners, first } of seen.touched) {
      // Every session with a part in the file is told, not only the first one found.
      const theirs = tickets.filter(({ data }) => owners.some((id) => data.sessions.includes(id)));
      for (const ticket of theirs.length ? theirs : [null]) {
        const atIt = ticket?.data.granted && ticket.data.turn?.files.includes(rel);
        const open = atIt && queue.turnOf(ticket).state === 'open';
        // Told once: when this session comes to the file, or while the other still works on it.
        if (!first && !open) continue;
        const who = ticket ? queue.labelOf(ticket) : `session ${owners[0].slice(0, 8)}`;
        const group = groups.get(who) ?? { ticket, files: [] };
        groups.set(who, { ...group, files: [...group.files, rel] });
      }
    }
    const lines = [];
    for (const [who, { ticket, files }] of groups) {
      lines.push(text.commandTouched(who, files));
      if (ticket && ticket.seq !== mine?.seq)
        leaveNote(ticket.data.pid, text.touchedByOther(me, files));
    }
    const whoOf = (id) => {
      const ticket = tickets.find(({ data }) => data.sessions.includes(id));
      return ticket ? queue.labelOf(ticket) : `session ${id.slice(0, 8)}`;
    };
    const together = new Map();
    for (const { rel, joint: found } of joint) {
      const who = text.series(found.with.map(whoOf));
      together.set(who, [...(together.get(who) ?? []), rel]);
    }
    for (const [who, files] of together) lines.push(text.jointChange(who, files));
    const named = [...groups.values()].flatMap((group) => group.files);
    const shared = [...new Set([...named, ...joint.map((file) => file.rel)])];
    const settle = () => shareParts(sessionId, joint);
    return { rels: seen.rels, shared, context: lines.join('\n'), settle };
  } finally {
    seen.done();
  }
}
