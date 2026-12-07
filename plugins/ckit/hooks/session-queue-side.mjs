// The session queue under sessionQueue.sideBySide 2, loaded by session-queue-handler.mjs in
// place of its own flow: a call waits only for a file the other session's open turn holds.
import { GIT_ROOT, ROOT } from '../src/lib/root.mjs';
import { afterWait, gaveUp, judge, KEEP_WAITING } from './session-queue-handler.mjs';
import * as text from './session-queue-text.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const STOP_GIT_MS = 5000;

const print = (value) => process.stdout.write(JSON.stringify(value));
const tell = (fields) => print({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
const deny = (reason) => tell({ permissionDecision: 'deny', permissionDecisionReason: reason });
const working = (tickets, mine) =>
  tickets.filter((ticket) => ticket.data.granted && ticket.seq !== mine?.seq);

export async function run(input, ctx) {
  if (input.hook_event_name === 'PreToolUse') return before(input, ctx);
  // A subagent's stop is not the end of the session's turn.
  if (!input.agent_id) return turnEnd(input, ctx);
}

async function before(input, ctx, again = false) {
  const { env, settings, queue, owner } = ctx;
  const tool = input.tool_name;
  if (!EDIT_TOOLS.has(tool) && !SHELL_TOOLS.has(tool)) return;
  const mode = input.permission_mode;
  const takes = queue.takesPart(mode, settings, env);
  const tickets = queue.readQueue();
  const mine = tickets.find((ticket) => queue.isMine(ticket, owner));
  if (!mine && !takes) return;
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
  if (await refusedAnyway(input, owner)) {
    if (state.created) queue.leave(owner);
    return;
  }
  const answer = (found) => deny(text.placeWait(holders(queue, found), found, pushed(settings)));
  if (sticky(state.mine, settings)) return answer(held);
  const entry = { mode: input.permission_mode, turn: round.turn };
  const waited = await queue.waitForTurn(owner, settings, entry);
  if (waited.outcome === 'granted')
    return atWork(input, ctx, waited.state, { ...round, rounds: waited.rounds });
  // Nobody is left to hear the answer of a hook whose Claude process has ended.
  if (waited.outcome === 'orphan') return;
  queue.mark(owner, { denied: { at: Date.now(), prompt: input.prompt_id ?? null } });
  answer(waited.held ?? held);
}

const pushed = (settings) => settings.release === 'pushed' && Boolean(GIT_ROOT);

const holders = (queue, held) =>
  [held, ...(held?.others ?? [])]
    .filter(Boolean)
    .map((entry) => `${queue.labelOf(entry.head, entry.turn.status)} ${queue.whyHeld(entry)}`)
    .join('; ');

// What the session guard refuses anyway is not worth a wait, nor a place in the queue.
async function refusedAnyway(input, owner) {
  if (!SHELL_TOOLS.has(input.tool_name)) return false;
  const judged = await judge(input, owner.sessionId).catch(() => null);
  return judged?.verdict.decision === 'deny';
}

// Calls of one message come one after the other: the ones behind a call that was sent back go
// back at once, or the model would hear of the first only after a wait for each.
function sticky(mine, settings) {
  const started = Math.min(Date.now(), performance.timeOrigin);
  const denied = mine.data.denied;
  return Boolean(denied) && started - denied.at < settings.stickyMs;
}

// This session is one of those at work here. A call that changes files passes when the other
// session's open turn holds none of them; one that needs the directory to itself when it is alone.
async function atWork(input, ctx, state, round) {
  const { settings, queue, owner } = ctx;
  const { call, turn, takes } = round;
  const lanes = await import('../src/lib/session-queue-lanes.mjs');
  const said = lanes.takeNotes(owner.pid);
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
      if (await refusedAnyway(input, owner)) return out();
      const answer = (held) => {
        const who = held ? queue.labelOf(held.ticket, held.turn.status) : 'another session';
        const waits = want.wide ? text.wideWait : text.fileWait;
        deny(waits(who, held ?? { turn: { state: 'open' }, files: call.claims }));
      };
      if (sticky(mine, settings)) return answer(passed.held);
      const first = passed.held;
      passed = await lanes.waitToPass(owner, settings, want);
      if (passed.outcome === 'slice') {
        const held = passed.held ?? first;
        const note = { at: Date.now(), prompt: input.prompt_id ?? null, wide: want.wide };
        queue.mark(owner, { denied: { ...note, files: held?.files ?? call.claims } });
        return answer(held);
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
      said.push(text.yielded(who, passed.yielded.files));
    } else if (passed.blocked) {
      const { at, label: who, since, files: held = [] } = passed.blocked;
      const files = [...new Set([...held, ...queue.changedSince(since)])];
      said.push(text.afterFileWait({ waitedMs: Date.now() - at, who, files }));
    }
  }
  notes(input, ctx, mine, said, fresh);
  // After the wait, not before it: what the other session changed until now is its own part.
  if (call.kind === 'files') await handOver(owner.sessionId, call.claims);
  const beside = working(queue.readQueue(), mine);
  if (call.kind === 'wide' || (call.watch && beside.length)) {
    const watch = await import('../src/lib/session-queue-watch.mjs');
    const about = { sessionId: owner.sessionId, seq: mine.seq, wide: call.kind === 'wide' };
    watch.openWatch(input.tool_use_id, about);
  }
  // The session guard judged this call when it was made; the wait may have overtaken that.
  out(waited ? await afterWait(input, owner).catch(() => null) : null);
}

// What a session at work is told without having asked: once after it got its place, and once
// in a turn that another session works beside it or that others wait for a place.
function notes(input, { settings, queue, owner }, mine, said, fresh) {
  const tickets = queue.readQueue();
  const beside = working(tickets, mine);
  const who = beside.map((ticket) => queue.labelOf(ticket)).join(' and ');
  if (fresh) {
    const { at, ahead, seen } = mine.data;
    const waited = { waitedMs: Date.now() - at, ahead, files: queue.changedSince(seen) };
    said.push(text.placed({ ...waited, beside: who }));
  }
  if (input.agent_id) return;
  const waiting = tickets.filter((ticket) => !ticket.data.granted).length;
  const about = pushed(settings) ? waiting : 0;
  if (!beside.length && !about) return;
  const told = [input.prompt_id ?? 'turn', ...beside.map((ticket) => ticket.seq), about ? 'w' : ''];
  if (mine.data.told === told.join('|')) return;
  queue.mark(owner, { told: told.join('|') });
  if (beside.length) said.push(text.sideNote(who));
  if (about) said.push(text.waitersNote(waiting));
}

// A file that two sessions changed has a ledger of who changed which part: `ckit stage` reads
// it. `changed` are the files of a change that has already happened, as the watch saw them.
async function handOver(sessionId, rels, changed = null) {
  try {
    if (!sessionId || !(changed ?? rels).length) return;
    const { AS_COMMITTED, handOverAll } = await import('../src/lib/ledger.mjs');
    if (!changed) return handOverAll(sessionId, rels);
    // Without a copy, a file that was changed before the command held nobody knows what.
    const was = ({ copy, wasDirty }) => copy ?? (wasDirty ? null : AS_COMMITTED);
    const before = Object.fromEntries(changed.map((file) => [file.rel, was(file)]));
    handOverAll(sessionId, Object.keys(before), before);
  } catch {
    return;
  }
}

async function turnEnd(input, { settings, queue, owner }) {
  const tickets = queue.readQueue();
  const mine = tickets.find((ticket) => queue.isMine(ticket, owner));
  if (!mine) return;
  const stops = { closed: Date.now(), closedBefore: mine.data.closed ?? 0 };
  queue.mark(owner, stops, { keepTime: true });
  if (input.hook_event_name !== 'Stop') return;
  if (gaveUp(input, mine, tickets[0], { lanes: settings.lanes }))
    return print({ decision: 'block', reason: mine.data.granted ? text.KEEP_CALL : KEEP_WAITING });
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

// After a shell command the queue watched: the files it changed beyond those its line names,
// and a line for Claude when one of them held the work of another session.
export async function afterShell(toolUseId, sessionId) {
  const { closeWatch } = await import('../src/lib/session-queue-watch.mjs');
  const seen = closeWatch(toolUseId, sessionId);
  try {
    await handOver(sessionId, [], seen.files);
    if (!seen.touched.length) return { rels: seen.rels, shared: [], context: '' };
    const queue = await import('../src/lib/session-queue.mjs');
    const { leaveNote } = await import('../src/lib/session-queue-lanes.mjs');
    const tickets = queue.readQueue();
    const mine = tickets.find((ticket) => ticket.data.sessions.includes(sessionId));
    const me = mine ? queue.labelOf(mine) : `session ${sessionId.slice(0, 8)}`;
    const groups = new Map();
    for (const { rel, owners, first } of seen.touched) {
      const ticket = tickets.find(({ data }) => owners.some((id) => data.sessions.includes(id)));
      const atIt = ticket?.data.granted && ticket.data.turn?.files.includes(rel);
      const open = atIt && queue.turnOf(ticket).state === 'open';
      // Told once: when this session comes to the file, or while the other still works on it.
      if (!first && !open) continue;
      const who = ticket ? queue.labelOf(ticket) : `session ${owners[0].slice(0, 8)}`;
      const group = groups.get(who) ?? { ticket, files: [] };
      groups.set(who, { ...group, files: [...group.files, rel] });
    }
    const lines = [];
    for (const [who, { ticket, files }] of groups) {
      lines.push(text.commandTouched(who, files));
      if (ticket && ticket.seq !== mine?.seq)
        leaveNote(ticket.data.pid, text.touchedByOther(me, files));
    }
    const shared = [...groups.values()].flatMap((group) => group.files);
    return { rels: seen.rels, shared, context: lines.join('\n') };
  } finally {
    seen.done();
  }
}
