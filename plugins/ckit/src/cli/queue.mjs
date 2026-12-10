// ckit queue [status] [--json] | release [<session>]
// Shows which sessions take turns in this directory and why, and takes one out of the queue.
import { loadConfig } from '../lib/config.mjs';
import { GIT_ROOT, ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import { queueCall } from '../lib/session-queue-call.mjs';
import {
  judgeHead,
  labelOf,
  listed,
  liveWaits,
  pendingFiles,
  queueSettings,
  readQueue,
  readStatus,
  release,
  turnOf,
  whyHeld,
} from '../lib/session-queue.mjs';

const USAGE = `usage: ckit queue [status] [--json] | release [<session>]

Sessions that run on their own (acceptEdits, auto, bypassPermissions, dontAsk, headless runs)
share a directory, two at a time by default (sessionQueue.sideBySide, 1 to 4): all of them
work, and a call waits only for a file another one changed in the turn it is in. One session
more waits until one of them is done and, under the "pushed" rule, the files it changed are
committed and on a remote. With sideBySide 1 one session holds the directory and every other
one waits like that.

  status             who works in the directory, who waits, and why (the default)
                     --json   the same as JSON
  release            take the first session out of the queue, so the next one starts; side by
                     side, the one session at work whose turn is over
  release <session>  take that session out: its name or the first letters of its id, as the
                     status prints them, or the number of its ticket

Reading the queue changes nothing. Inside a Claude Code session, \`release\` asks you first.
`;

const say = (text) => process.stdout.write(`${text}\n`);
const fail = (text) => process.stderr.write(`ckit queue: ${text}\n`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const COUNT = ['no', 'one', 'two', 'three', 'four'];
const NEXT = ['', 'second', 'third', 'fourth', 'fifth'];

function span(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// A waiting session that is idle has given up the call that was held back; its place stays.
function waiterState(turn) {
  if (turn.state === 'gone')
    return 'its process is gone; the next call of a session here removes it';
  if (turn.state === 'over') return 'has stopped; its place is kept';
  return 'waits';
}

// Side by side every ticket that was let in works in the directory, not only the first.
const worksHere = (ticket, index, settings) =>
  settings.lanes > 1 ? Boolean(ticket.data.granted) : index === 0;

// What a session at work waits for right now: files of the ones it names, or to be alone.
function waitOf(ticket, tickets) {
  const [wait] = liveWaits(ticket);
  const others = [wait?.for, ...(wait?.also ?? [])]
    .map((seq) => tickets.find((entry) => entry.seq === seq))
    .filter(Boolean);
  if (!others.length) return null;
  const session = others.map((other) => labelOf(other)).join(' and ');
  return { session, files: wait.files ?? [], alone: Boolean(wait.wide) };
}

function rows(settings) {
  const me = sessionIdFromEnv();
  const tickets = readQueue();
  return tickets.map((ticket, index) => {
    // One look cannot watch a ticket rest: the time since its turn was marked as ended stands in.
    const { seq, mtimeMs, raw } = ticket;
    const memo = { seq, mtimeMs, raw, since: ticket.data.closed ?? Date.now() };
    const works = worksHere(ticket, index, settings);
    const verdict = works ? judgeHead(ticket, settings, memo) : null;
    const turn = verdict?.turn ?? turnOf(ticket);
    const side = settings.lanes > 1 && works;
    return {
      number: ticket.seq,
      place: index + 1,
      holds: works,
      turnFiles: side && turn.state === 'open' ? (ticket.data.turn?.files ?? []) : [],
      waitsFor: side ? waitOf(ticket, tickets) : null,
      label: labelOf(ticket, turn.status),
      thisSession: Boolean(me && ticket.data.sessions.includes(me)),
      pid: ticket.data.pid,
      sessions: ticket.data.sessions,
      mode: ticket.data.mode ?? null,
      since: ticket.data.at,
      heldSince: ticket.data.granted?.at ?? null,
      state: turn.state,
      why: verdict ? whyHeld(verdict) : waiterState(turn),
      pending: verdict?.pending ?? null,
    };
  });
}

function rule(settings) {
  if (!settings.enabled) return 'off (sessionQueue.enabled or CLAUDE_KIT_SESSION_QUEUE)';
  const { lanes } = settings;
  const next =
    lanes > 1 ? `${COUNT[lanes]} sessions work side by side; a ${NEXT[lanes]}` : 'the next session';
  if (settings.release === 'turn') return `${next} starts when a turn is over`;
  return GIT_ROOT
    ? `${next} starts when a turn is over and its files are committed and pushed`
    : `${next} starts when a turn is over (no git repository here)`;
}

// The line of one session side by side: what it does, the files of its open turn, its wait.
function sideLine(row, who, mode) {
  if (!row.holds) {
    const time = `in the queue for ${span(Date.now() - row.since)}`;
    return `  ${row.place}  ${who} · ${mode} · waits for a free place · ${time}`;
  }
  const parts = [`  ${row.place}  ${who}`, mode, 'works here', row.why];
  if (row.waitsFor?.alone) parts.push(`waits to be alone here, for ${row.waitsFor.session}`);
  else if (row.waitsFor)
    parts.push(`waits for ${listed(row.waitsFor.files)} of ${row.waitsFor.session}`);
  else if (row.turnFiles.length) parts.push(`in its turn: ${listed(row.turnFiles)}`);
  return [...parts, `for ${span(Date.now() - (row.heldSince ?? row.since))}`].join(' · ');
}

function status(settings, json) {
  const tickets = rows(settings);
  if (json) {
    const head = { root: ROOT, enabled: settings.enabled, release: settings.release };
    say(JSON.stringify({ ...head, sideBySide: settings.lanes, tickets }, null, 2));
    return 0;
  }
  say(`session queue of ${ROOT}: ${rule(settings)}`);
  if (!tickets.length) say('  nobody is in the queue');
  for (const row of tickets) {
    const who = `${row.label}${row.thisSession ? ', this session' : ''}`;
    const mode = row.mode ?? 'mode unknown';
    if (settings.lanes > 1) {
      say(sideLine(row, who, mode));
      continue;
    }
    const time = row.holds
      ? `holds the directory for ${span(Date.now() - (row.heldSince ?? row.since))}`
      : `in the queue for ${span(Date.now() - row.since)}`;
    say(`  ${row.place}  ${who} · ${mode} · ${row.why} · ${time}`);
  }
  return 0;
}

// The name of a session as the status prints it: all of it, or its first letters.
function byName(tickets, word) {
  const want = word.toLowerCase();
  const names = tickets.map(({ data }) => readStatus(data.statusFile, data.pid)?.name ?? '');
  const fits = (test) => tickets.filter((ticket, at) => test(names[at].toLowerCase()));
  const whole = fits((name) => name === want);
  return whole.length ? whole : fits((name) => name.startsWith(want));
}

// Without a word: the first ticket, or side by side the one session at work whose turn is over.
function find(tickets, word, settings) {
  if (word) {
    // A label pasted from the status ends in the start of the id: that part names the session.
    const id = /\(([0-9a-f]{8})\)$/.exec(word)?.[1] ?? word;
    const found = tickets.filter(
      (ticket) =>
        String(ticket.seq) === id || ticket.data.sessions.some((session) => session.startsWith(id)),
    );
    return found.length ? found : byName(tickets, word);
  }
  const atWork = tickets.filter((ticket) => ticket.data.granted);
  if (settings.lanes === 1 || atWork.length < 2) return tickets.slice(0, 1);
  return atWork.filter((ticket) => turnOf(ticket).state !== 'open');
}

function letGo(word, settings) {
  const tickets = readQueue();
  if (!tickets.length) {
    fail('nobody is in the queue of this directory');
    return 1;
  }
  const found = find(tickets, word, settings);
  if (!word && found.length !== 1) {
    const names = tickets.filter((ticket) => ticket.data.granted).map((ticket) => labelOf(ticket));
    const pair = names.length === 2;
    const done = pair ? 'both are done' : `${found.length} of them are done`;
    const state = found.length ? done : pair ? 'neither is done' : 'none of them is done';
    fail(
      `${COUNT[names.length] ?? names.length} sessions work here (${names.join(', ')}) and ${state}: name the one to take out, \`ckit queue release <session>\``,
    );
    return 1;
  }
  if (found.length !== 1) {
    fail(
      found.length
        ? `"${word}" fits ${found.length} sessions in the queue; give more of the id`
        : `no session "${word}" in the queue; \`ckit queue\` lists them`,
    );
    return 1;
  }
  const [target] = found;
  const turn = turnOf(target);
  const label = labelOf(target, turn.status);
  const me = sessionIdFromEnv();
  const works = (ticket) => worksHere(ticket, tickets.indexOf(ticket), settings);
  // Out of the queue, a waiting session only joins again at the end with its next call.
  if (me && target.data.sessions.includes(me) && !works(target)) {
    const names = tickets.filter(works).map((ticket) => labelOf(ticket));
    fail(
      `${label} is this session and waits for a place: taking it out would only move it to the end of the queue. To let it start, take out a session at work: ${names.join(', ')}`,
    );
    return 1;
  }
  const files = pendingFiles(target);
  if (!release(target.seq)) {
    fail(`${label} left the queue in the meantime`);
    return 1;
  }
  say(`${label} is out of the queue of ${ROOT}.`);
  if (files.length)
    say(
      `It changed ${plural(files.length, 'file')} while it held the directory: ${listed(files)}. Check that they are committed before another session edits them.`,
    );
  if (turn.state === 'open')
    say('It is still at work: its next call joins the queue again, at the end.');
  const rest = readQueue();
  const more = rest.length > 1 ? `, ${plural(rest.length - 1, 'session')} behind it` : '';
  say(rest.length ? `Next: ${labelOf(rest[0])}${more}.` : 'The queue is empty.');
  return 0;
}

export function run(argv) {
  const call = queueCall(argv.map((text) => ({ text })));
  if (call.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const settings = queueSettings(loadConfig().sessionQueue);
  const usage = (text) => {
    fail(text);
    process.stderr.write(USAGE);
    return 2;
  };
  if (call.unknown) return usage(`unknown option "${call.unknown}"`);
  if (call.action === 'status')
    return call.words.length ? usage('status takes no argument') : status(settings, call.json);
  if (call.action !== 'release') return usage(`unknown action "${call.action}"`);
  if (call.json) return usage('--json goes with status');
  if (call.words.length > 1) return usage('release takes one session');
  return letGo(call.words[0], settings);
}
