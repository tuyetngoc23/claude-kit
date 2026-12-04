// ckit queue [status] [--json] | release [<session>]
// Shows which sessions take turns in this directory and why, and takes one out of the queue.
import { loadConfig } from '../lib/config.mjs';
import { GIT_ROOT, ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import { queueCall } from '../lib/session-queue-call.mjs';
import {
  judgeHead,
  labelOf,
  listed,
  pendingFiles,
  queueSettings,
  readQueue,
  release,
  turnOf,
  whyHeld,
} from '../lib/session-queue.mjs';

const USAGE = `usage: ckit queue [status] [--json] | release [<session>]

Sessions that run on their own (acceptEdits, auto, bypassPermissions, dontAsk, headless runs)
take turns in a directory. The first one holds it; the others wait until its turn is over and,
under the "pushed" rule, the files it changed are committed and on a remote.

  status             who holds the directory, who waits, and why (the default)
                     --json   the same as JSON
  release            take the first session out of the queue, so the next one starts
  release <session>  take that session out: the first letters of its id, or its number

Reading the queue changes nothing. Inside a Claude Code session, \`release\` asks you first.
`;

const say = (text) => process.stdout.write(`${text}\n`);
const fail = (text) => process.stderr.write(`ckit queue: ${text}\n`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function span(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// A waiting session that is idle has given up the call that was held back; its place stays.
function waiterState(turn) {
  if (turn.state === 'gone') return 'its process is gone; its ticket goes when its turn comes';
  if (turn.state === 'over') return 'has stopped; its place is kept';
  return 'waits';
}

function rows(settings) {
  const me = sessionIdFromEnv();
  return readQueue().map((ticket, index) => {
    // One look cannot watch a ticket rest: the time since its turn was marked as ended stands in.
    const { seq, mtimeMs, raw } = ticket;
    const memo = { seq, mtimeMs, raw, since: ticket.data.closed ?? Date.now() };
    const verdict = index === 0 ? judgeHead(ticket, settings, memo) : null;
    const turn = verdict?.turn ?? turnOf(ticket);
    return {
      number: ticket.seq,
      place: index + 1,
      holds: index === 0,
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
  if (settings.release === 'turn') return 'the next session starts when a turn is over';
  return GIT_ROOT
    ? 'the next session starts when a turn is over and its files are committed and pushed'
    : 'the next session starts when a turn is over (no git repository here)';
}

function status(settings, json) {
  const tickets = rows(settings);
  if (json) {
    const head = { root: ROOT, enabled: settings.enabled, release: settings.release };
    say(JSON.stringify({ ...head, tickets }, null, 2));
    return 0;
  }
  say(`session queue of ${ROOT}: ${rule(settings)}`);
  if (!tickets.length) say('  nobody is in the queue');
  for (const row of tickets) {
    const who = `${row.label}${row.thisSession ? ', this session' : ''}`;
    const time = row.holds
      ? `holds the directory for ${span(Date.now() - (row.heldSince ?? row.since))}`
      : `in the queue for ${span(Date.now() - row.since)}`;
    say(`  ${row.place}  ${who} · ${row.mode ?? 'mode unknown'} · ${row.why} · ${time}`);
  }
  return 0;
}

function find(tickets, word) {
  if (!word) return tickets.slice(0, 1);
  return tickets.filter(
    (ticket) =>
      String(ticket.seq) === word || ticket.data.sessions.some((id) => id.startsWith(word)),
  );
}

function letGo(word) {
  const tickets = readQueue();
  if (!tickets.length) {
    fail('nobody is in the queue of this directory');
    return 1;
  }
  const found = find(tickets, word);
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
  return letGo(call.words[0]);
}
