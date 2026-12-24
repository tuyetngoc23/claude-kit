// The session queue itself: holds a shell or edit call back until it is this session's turn in
// the directory, and marks where a turn ends. hooks/session-queue.mjs loads it for each event.
import fs from 'node:fs';
import path from 'node:path';
import { AWAY, GIT_ROOT, projectHash, QUEUE_DIR, ROOT, STATE_DIR } from '../src/lib/root.mjs';
import { emit, IN_DIR, LEAD, pause, PLACE, THIS_DIR } from './hook-output.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// Every mode a config can name. A session in another mode is looked at only while it has a ticket.
const QUEUE_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk']);
// A turn ends in one of three ways: Claude is done, the request failed, or the turn was interrupted.
const TURN_ENDS = new Set(['Stop', 'StopFailure', 'Interrupt']);
const TICKET = /^\d+\.json$/;
const STOP_GIT_MS = 5000;
const STOP_RACE_MS = 2000;
// What the queue of another clone gets to end a turn in: less than the hook itself has.
const STOP_MS = 12_000;
const STOP_FAILURE_MS = 4000;

const HOLDER_NOTE = (waiting) =>
  `${LEAD} ${plural(waiting, 'other session')} ${waiting === 1 ? 'waits' : 'wait'} for ${THIS_DIR}. They start when this turn is over and the files this session changed are committed and pushed. If the user's message asked for git, commit and push your files when the work is done. If it did not, do not commit on your own: end your reply with one line that names the files left uncommitted.`;
export const KEEP_WAITING = `${LEAD} this session still waits for its turn ${IN_DIR}, and the call that was held back has not run. Make the same call again to keep its place: it waits and runs when the session ahead is done. Stop only if the user told you not to wait.`;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const print = emit;
const tell = (fields) => print({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });

function hasTicket(dir) {
  try {
    return fs.readdirSync(dir).some((name) => TICKET.test(name));
  } catch {
    return false;
  }
}

const anyTicket = () => hasTicket(path.join(QUEUE_DIR, 'tickets'));
const queueOf = (root) => path.join(STATE_DIR, 'projects', projectHash(root), 'queue', 'tickets');

// Whether any directory on this machine has a session in its queue.
function anyTicketAnywhere() {
  const projects = path.join(STATE_DIR, 'projects');
  try {
    const names = fs.readdirSync(projects);
    return names.some((name) => hasTicket(path.join(projects, name, 'queue', 'tickets')));
  } catch {
    return false;
  }
}

export async function run(input, env = process.env) {
  const event = input?.hook_event_name;
  if (event !== 'PreToolUse' && !TURN_ENDS.has(event)) return;
  if (!AWAY && (await elsewhere(input, env))) return;
  return here(input, env);
}

async function here(input, env) {
  const ctx = await context(input, env);
  if (!ctx) return;
  // Sessions that work side by side follow rules of their own, loaded only where they apply.
  if (ctx.settings.lanes > 1) return (await import('./session-queue-side.mjs')).run(input, ctx);
  if (input.hook_event_name === 'PreToolUse') await before(input, ctx);
  // A subagent's stop is not the end of the session's turn.
  else if (!input.agent_id) await turnEnd(input, ctx);
}

// With policy.otherCheckouts "clones" a call that works in another clone of the repository goes
// through the queue of that clone too, and a turn ends in every queue its process is in.
async function elsewhere(input, env) {
  if (env.CLAUDE_KIT_SESSION_QUEUE === 'off') return false;
  const call = input.hook_event_name === 'PreToolUse';
  if (call && !EDIT_TOOLS.has(input.tool_name) && input.tool_name !== 'Bash') return false;
  const candidate =
    call && (QUEUE_MODES.has(input.permission_mode) || env.CLAUDE_CODE_SESSION_ATTENDED === '0');
  let places = [];
  let visits = [];
  let dispatch = null;
  try {
    // Most calls end here: this session would queue nowhere, and no queue holds a ticket.
    if (!candidate && !anyTicketAnywhere()) return false;
    const { loadConfig } = await import('../src/lib/config.mjs');
    if (loadConfig().policy?.otherCheckouts !== 'clones') return false;
    const { heldElsewhere } = await import('../src/lib/session-queue-across.mjs');
    const held = heldElsewhere([process.ppid, Number(env.CLAUDE_PID)]);
    const across = await import('./checkout-dispatch.mjs');
    if (call) {
      places = across.guestsOf('queue', input);
      // A session the user attends to has business only in a queue that holds tickets.
      if (!candidate) places = places.filter((place) => hasTicket(queueOf(place)));
      const due = held.filter(({ ticket }) => dueVisit(ticket, input, candidate));
      visits = due.map(({ root }) => root).filter((root) => !places.includes(root));
    } else if (!input.agent_id) places = held.map(({ root }) => root);
    dispatch = across.dispatch;
  } catch {
    return false;
  }
  if (!places.length && !visits.length) return false;
  const main = { run: (event) => here(event, env), tidy: (event) => tidy(event, env) };
  const stops = input.hook_event_name === 'Stop' ? STOP_MS : STOP_FAILURE_MS;
  const options = { places: [...new Set(places)], visits: [...new Set(visits)], env };
  await dispatch('queue', input, main, { ...options, budgetMs: call ? 0 : stops });
  return true;
}

// Whether the ticket this process holds in the queue of another clone has to hear of a call that
// does not work there: a new turn holds no file of the one before, and a stale label or place goes.
function dueVisit({ data }, input, candidate) {
  if (data.pane?.pid && !answers(data.pane.pid)) return true;
  if (!data.granted) return !candidate;
  return !input.agent_id && Boolean(data.wide || data.turn?.id !== (input.prompt_id ?? 'turn'));
}

// The call does not work in this directory, where its process holds a ticket: see `dueVisit`.
export async function visit(input, env = process.env) {
  const ctx = await context(input, env);
  if (!ctx) return;
  const { settings, queue, owner } = ctx;
  const mine = queue.readQueue().find((ticket) => queue.isMine(ticket, owner));
  if (!mine) return;
  await dropLabel(ctx, mine);
  const mode = input.permission_mode;
  if (!mine.data.granted) {
    if (!queue.takesPart(mode, settings, env)) queue.leave(owner);
    return;
  }
  const turn = { id: input.prompt_id ?? 'turn', agent: Boolean(input.agent_id) };
  const lanes = settings.lanes;
  queue.enter(owner, { mode, create: false, lanes, turn: lanes > 1 ? turn : null });
}

// A wait that was stopped because another clone answered for the call leaves no note on the
// ticket: the next call would report it as a call the user stopped.
export async function tidy(input, env = process.env) {
  const ctx = await context(input, env);
  if (!ctx || ctx.settings.lanes < 2) return;
  const { endWait } = await import('../src/lib/session-queue-lanes.mjs');
  endWait(ctx.owner);
}

// What every event needs, or null where the queue has nothing to do.
async function context(input, env) {
  if (env.CLAUDE_KIT_SESSION_QUEUE === 'off') return null;
  // Most calls end here: nobody queues in this directory and this session would not either.
  const candidate =
    input.hook_event_name === 'PreToolUse' &&
    (QUEUE_MODES.has(input.permission_mode) || env.CLAUDE_CODE_SESSION_ATTENDED === '0');
  if (!candidate && !anyTicket()) return null;
  const [{ loadConfig }, queue, { isSessionId }] = await Promise.all([
    import('../src/lib/config.mjs'),
    import('../src/lib/session-queue.mjs'),
    import('../src/lib/manifest.mjs'),
  ]);
  const settings = queue.queueSettings(loadConfig().sessionQueue, env);
  if (!settings.enabled) return null;
  const owner = queue.ownerOf(isSessionId(input.session_id) ? input.session_id : null, env);
  return owner.pid ? { env, settings, queue, owner } : null;
}

// A session that ends its turn after a "not yet" would never do what it was asked: each one
// earns a send-back. With `lanes` above 1 a call of a session that works here is held back too.
export function gaveUp(input, mine, head, { atOnce = true, lanes = 1 } = {}) {
  const denied = mine?.data.denied;
  if (!head || !denied?.prompt || (lanes === 1 && mine.seq === head.seq)) return false;
  if (denied.prompt !== input.prompt_id) return false;
  return !input.stop_hook_active || denied.at > lastStop(mine.data, atOnce);
}

// How long the first wait of a turn lasts where a user watches, so that the session can say
// whom it waits for before it waits long. Null where the call waits for a whole slice at once.
export function tellFirstMs(input, mine, { env, settings }) {
  if (env.CLAUDE_CODE_SESSION_ATTENDED === '0' || input.agent_id) return null;
  if (!(settings.tellMs < settings.sliceMs)) return null;
  return mine?.data.waitTold === (input.prompt_id ?? 'turn') ? null : settings.tellMs;
}

const ID_TAIL = / \([0-9a-f]{8}\)$/;
const answers = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// While a call waits long, the herdr pane of its session says for whom. `ahead` are the tickets
// in the way; the mark on the ticket lets a later call take off the label of a hook that was stopped.
export async function withLabel({ env, queue, owner }, ahead, wait) {
  const tickets = ahead.filter(Boolean);
  if (env.HERDR_ENV !== '1' || !tickets.length) return wait();
  const { paneLabel, showsLabels } = await import('../src/lib/session-queue-pane.mjs');
  if (!(await showsLabels(env))) return wait();
  const names = tickets.map((ticket) => queue.labelOf(ticket).replace(ID_TAIL, ''));
  // The mark goes first: a hook stopped right after the label would leave one nobody takes off.
  markPane(queue, owner, { pid: process.pid });
  await paneLabel(names, env);
  try {
    return await wait();
  } finally {
    await paneLabel([], env);
    markPane(queue, owner, null);
  }
}

// A label is decoration: a ticket that cannot be written right now does not stop the call.
function markPane(queue, owner, pane) {
  try {
    queue.mark(owner, { pane }, { keepTime: true });
  } catch {
    // The next call of the session takes the label off, or the user's next message does.
  }
}

// Takes off the label that a hook of this session left behind when it was stopped while it waited.
export async function dropLabel({ env, queue, owner }, mine) {
  const pid = mine?.data.pane?.pid;
  if (!pid || answers(pid) || env.HERDR_ENV !== '1') return;
  const { paneLabel } = await import('../src/lib/session-queue-pane.mjs');
  await paneLabel([], env);
  markPane(queue, owner, null);
}

// The stop before this one. Who asks later than the queue itself finds this stop marked
// already: a mark that young is skipped.
const lastStop = ({ closed = 0, closedBefore = 0 }, atOnce) =>
  !atOnce && Date.now() - closed < STOP_RACE_MS ? closedBefore : closed;

// Whether this stop is sent back. The session guard asks too: it forgets what the user's
// message asked for when a turn ends, and a turn that goes on has not ended.
export async function keepsTurn(input, env = process.env) {
  if (input?.hook_event_name !== 'Stop' || input.agent_id) return false;
  const ctx = await context(input, env);
  if (ctx) {
    const tickets = ctx.queue.readQueue();
    const mine = tickets.find((ticket) => ctx.queue.isMine(ticket, ctx.owner));
    if (gaveUp(input, mine, tickets[0], { atOnce: false, lanes: ctx.settings.lanes })) return true;
  }
  return AWAY ? false : keptElsewhere(input, env);
}

// The same question to the queues of the other clones this process works in: each of them
// sends the stop back on its own.
async function keptElsewhere(input, env) {
  if (env.CLAUDE_KIT_SESSION_QUEUE === 'off' || !anyTicketAnywhere()) return false;
  const [{ loadConfig }, queue, { isSessionId }, { heldElsewhere }] = await Promise.all([
    import('../src/lib/config.mjs'),
    import('../src/lib/session-queue.mjs'),
    import('../src/lib/manifest.mjs'),
    import('../src/lib/session-queue-across.mjs'),
  ]);
  if (loadConfig().policy?.otherCheckouts !== 'clones') return false;
  const owner = queue.ownerOf(isSessionId(input.session_id) ? input.session_id : null, env);
  for (const { root, ticket, queue: tickets } of heldElsewhere([owner.pid])) {
    if (!queue.isMine(ticket, owner)) continue;
    const settings = queue.queueSettings(loadConfig({ root }).sessionQueue, env);
    const asked = { atOnce: false, lanes: settings.lanes };
    if (settings.enabled && gaveUp(input, ticket, tickets[0], asked)) return true;
  }
  return false;
}

async function before(input, ctx) {
  const { env, settings, queue, owner } = ctx;
  const tool = input.tool_name;
  if (!EDIT_TOOLS.has(tool) && !SHELL_TOOLS.has(tool)) return;
  const mode = input.permission_mode;
  const takes = queue.takesPart(mode, settings, env);
  const tickets = queue.clearGone(queue.readQueue());
  const mine = tickets.find((ticket) => queue.isMine(ticket, owner));
  if (!mine && !takes) return;
  await dropLabel(ctx, mine);
  if (mine && mine.seq === tickets[0].seq) {
    const state = queue.enter(owner, { mode, create: false });
    if (queue.holds(state)) return holding(input, ctx, state, null);
  }
  if (!takes) {
    // A session the user attends to again gives up its place and runs.
    if (mine) queue.leave(owner);
    return;
  }
  if (await looks(input, queue)) return;
  let state = queue.enter(owner, { mode });
  let held = null;
  if (!queue.holds(state)) {
    // Tickets of sessions that are done or gone are cleared before anything is held back.
    const quick = await queue.waitForTurn(owner, { ...settings, sliceMs: 0 }, { mode });
    if (quick.outcome === 'granted') state = { ...quick.state, created: state.created };
    held = quick.held ?? null;
  }
  if (queue.holds(state)) return holding(input, ctx, state, null);
  return waiting(input, ctx, state, held);
}

async function looks(input, queue) {
  const cwd = input.cwd || ROOT;
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (EDIT_TOOLS.has(input.tool_name)) return !queue.ownPath(target, { cwd });
  const { looksOnly } = await import('../src/lib/session-queue-lookup.mjs');
  return looksOnly(input.tool_name, input.tool_input, { cwd });
}

// This session holds the directory. One that just got it after a wait is told what changed; one
// that others wait for is told so once in a turn.
async function holding(input, ctx, state, waited) {
  const { settings, queue, owner } = ctx;
  const waitedHere = (waited?.rounds ?? 0) > 0;
  const fresh = state.grantedNow && state.mine.data.ahead?.length > 0;
  if (waitedHere || fresh) {
    const out = {};
    if (fresh) out.additionalContext = grantText(queue, state.mine.data);
    // The session guard judged this call when it was made; the wait may have overtaken that.
    const stricter = waitedHere ? await afterWait(input, owner).catch(() => null) : null;
    if (stricter)
      Object.assign(out, {
        permissionDecision: stricter.decision,
        permissionDecisionReason: stricter.reason,
      });
    if (fresh || stricter) tell(out);
    return;
  }
  if (state.count < 2 || settings.release !== 'pushed' || !GIT_ROOT || input.agent_id) return;
  const turn = input.prompt_id ?? 'turn';
  if (state.mine.data.told === turn) return;
  queue.mark(owner, { told: turn });
  tell({ additionalContext: HOLDER_NOTE(state.count - 1) });
}

async function waiting(input, ctx, state, held) {
  const { settings, queue, owner } = ctx;
  const head = held?.head ?? state.head;
  // A Claude started from the shell of the session that holds the directory works for it.
  if (head && queue.runsUnder(owner.pid, head.data.pid)) {
    queue.leave(owner);
    return;
  }
  // What the session guard refuses anyway is not worth a wait, nor a place in the queue; what
  // it asks the user is asked now, and runs with their yes.
  const says = await guardSays(input, ctx);
  if (says) {
    if (state.created) queue.leave(owner);
    if (says.ask) {
      const who = held
        ? `${queue.labelOf(held.head, held.turn.status)} ${queue.whyHeld(held)}`
        : `another session holds ${THIS_DIR}`;
      const { askNow } = await import('./session-queue-text.mjs');
      tell({ permissionDecision: 'ask', permissionDecisionReason: askNow(says.ask, who) });
    }
    return;
  }
  // Calls of one message come one after the other: the ones behind a call that was sent back
  // go back at once, or the model would hear of the first only after a wait for each.
  const started = Math.min(Date.now(), performance.timeOrigin);
  const denied = state.mine.data.denied;
  if (denied && started - denied.at < settings.stickyMs)
    return deny(denyText(queue, held, settings));
  const first = tellFirstMs(input, state.mine, ctx);
  const slice = first ? { ...settings, sliceMs: first } : settings;
  const waited = await withLabel(ctx, head ? [head] : [], () =>
    queue.waitForTurn(owner, slice, { mode: input.permission_mode, sleep: pause }),
  );
  if (waited.outcome === 'granted') return holding(input, ctx, waited.state, waited);
  // Nobody is left to hear the answer of a hook whose Claude process has ended.
  if (waited.outcome === 'orphan') return;
  const note = { denied: { at: Date.now(), prompt: input.prompt_id ?? null } };
  if (!first) {
    queue.mark(owner, note);
    return deny(denyText(queue, waited.held ?? held, settings));
  }
  queue.mark(owner, { ...note, waitTold: input.prompt_id ?? 'turn' });
  const ahead = waited.held ?? held;
  const who = ahead
    ? `${queue.labelOf(ahead.head, ahead.turn.status)} ${queue.whyHeld(ahead)}`
    : 'another session holds it';
  const { tellFirst } = await import('./session-queue-text.mjs');
  deny(tellFirst(`for its turn ${IN_DIR}`, who, settings.sliceMs));
}

const deny = (reason) => tell({ permissionDecision: 'deny', permissionDecisionReason: reason });

function denyText(queue, held, settings) {
  const who = held
    ? `${queue.labelOf(held.head, held.turn.status)} ${queue.whyHeld(held)}`
    : `another session holds ${THIS_DIR}`;
  const place = held ? ` This session is number ${held.place} of ${held.count} in the queue.` : '';
  const rule =
    settings.release === 'pushed' && GIT_ROOT
      ? 'it runs once the session ahead is done and its work is committed and pushed'
      : 'it runs once the turn of the session ahead is over';
  return `${LEAD} not this session's turn yet. ${who}.${place} This is a wait, not a refusal, and it can come back many times over hours: make the same call again each time, at once, without counting the rounds and without reporting back, because a turn that ends here leaves the user's request undone; ${rule}. Reading and searching are not held back. Do not make the change another way. Only the user can let this session pass (\`ckit queue release\`).`;
}

function span(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function grantText(queue, data) {
  const files = queue.changedSince(data.seen);
  const changed = files.length
    ? `Files changed in the meantime: ${queue.listed(files, 20)}. Read`
    : 'The working tree may have changed in the meantime: read';
  return `${LEAD} this session waited ${span(Date.now() - data.at)} for ${data.ahead.join(', ')} and now holds ${THIS_DIR}. ${changed} a file again before you edit it, because what you read before the wait may be out of date.`;
}

// What the session guard says to a shell call that would wait: `deny`, or `ask` with its
// reason where somebody answers. Nobody answers in a headless run: there the call waits.
export async function guardSays(input, { env, owner }) {
  if (!SHELL_TOOLS.has(input.tool_name)) return null;
  const judged = await judge(input, owner.sessionId).catch(() => null);
  const verdict = judged?.verdict;
  if (verdict?.decision === 'deny') return { deny: true };
  const attended = env.CLAUDE_CODE_SESSION_ATTENDED !== '0';
  return verdict?.decision === 'ask' && attended ? { ask: verdict.reason } : null;
}

export async function judge(input, sessionId) {
  const [{ gitPolicy, judgeShell }, { readManifest }, { aliasLookup }] = await Promise.all([
    import('../src/lib/install-gate.mjs'),
    import('../src/lib/manifest.mjs'),
    import('../src/lib/shell-aliases.mjs'),
  ]);
  const command = input.tool_input?.command ?? '';
  const options = {
    cwd: input.cwd || ROOT,
    manifest: new Set(sessionId ? readManifest(sessionId) : []),
    dialect: input.tool_name === 'PowerShell' ? 'powershell' : 'bash',
    git: gitPolicy(),
    aliases: aliasLookup(),
  };
  const asked = { ...options, mode: input.permission_mode, note: input.tool_input?.description };
  const who = {
    sessionId,
    agent: Boolean(input.agent_id),
    promptId: input.prompt_id,
    transcriptPath: input.transcript_path,
  };
  return { command, options, verdict: await judgeShell(command, asked, who) };
}

// After a wait: the content a file had before this session touched it is taken again, and a
// line that writes with git is judged again. Returns a verdict only when it is a stricter one.
export async function afterWait(input, owner) {
  const { baselineFile, readManifest, saveBaseline } = await import('../src/lib/manifest.mjs');
  const id = owner.sessionId;
  const known = new Set(id ? readManifest(id) : []);
  const retake = (rels) => {
    // A file this session changed before keeps the content from before that change.
    for (const rel of id ? rels.filter((entry) => !known.has(entry)) : []) {
      fs.rmSync(baselineFile(id, rel), { force: true });
      saveBaseline(id, rel);
    }
  };
  if (EDIT_TOOLS.has(input.tool_name)) {
    const { ownPath } = await import('../src/lib/session-queue.mjs');
    const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    const rel = ownPath(target, { cwd: input.cwd || ROOT });
    retake(rel ? [rel] : []);
    return null;
  }
  const { command, options, verdict } = await judge(input, id);
  retake(verdict.writes ?? []);
  if (options.git !== 'working-branches') return null;
  const { evaluateCommand } = await import('../src/lib/policy.mjs');
  let gitWrite = false;
  const gitRules = () => {
    gitWrite = true;
    return { decision: 'deny', reason: '' };
  };
  evaluateCommand(command, { ...options, gitRules });
  return gitWrite && ['deny', 'ask'].includes(verdict.decision) ? verdict : null;
}

async function turnEnd(input, { settings, queue, owner }) {
  const tickets = queue.readQueue();
  const mine = tickets.find((ticket) => queue.isMine(ticket, owner));
  if (!mine) return;
  const stops = { closed: Date.now(), closedBefore: mine.data.closed ?? 0 };
  queue.mark(owner, stops, { keepTime: true });
  if (input.hook_event_name !== 'Stop') return;
  if (mine.seq !== tickets[0].seq) {
    if (gaveUp(input, mine, tickets[0])) print({ decision: 'block', reason: KEEP_WAITING });
    return;
  }
  if (tickets.length < 2 || settings.release !== 'pushed' || !GIT_ROOT) return;
  const files = queue.pendingFiles(mine);
  if (!files.length) return;
  const { pendingWork } = await import('../src/lib/session-queue-git.mjs');
  const pending = pendingWork(ROOT, files, { timeoutMs: STOP_GIT_MS });
  if (pending.state !== 'pending') return;
  const waiting = tickets.length - 1;
  const left = pending.kind === 'unpushed' ? 'committed but not pushed' : 'not committed';
  // For the user, not for Claude: whether to commit is theirs to decide.
  print({
    systemMessage: `ckit queue${PLACE && ` (${PLACE})`}: ${plural(waiting, 'session')} ${waiting === 1 ? 'waits' : 'wait'} for this one, which leaves ${plural(pending.files.length, 'file')} ${left}: ${queue.listed(pending.files)}. Ask it to commit and push, do it yourself, or let the next session start with \`ckit queue release\`.`,
  });
}
