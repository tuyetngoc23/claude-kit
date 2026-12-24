// ckit usage [--days <n>] [--since <date>] [--until <date>] [--here] [--config-dir <dir>] [--json]
//   Where the tokens of Claude Code sessions went, read from their transcripts.
import path from 'node:path';
import { defaultConfigDir } from '../lib/claude-settings.mjs';
import { tilde } from '../lib/installs.mjs';
import { agentsOf, headOf, listTranscripts, modelCallsOf, readEvents } from '../lib/transcript.mjs';
import { callsOf, dayOf, ownCallsOf, priceOf, summarize } from '../lib/usage.mjs';
import { dateOf, join, row, sessionsHere, share, short, Stop } from './report.mjs';

const USAGE = `usage: ckit usage [--days <n>] [--since <date>] [--until <date>] [--here] [--config-dir <dir>] [--json]

  --days <n>      the n days up to today, or the n days before --until (default: 7)
  --since <date>  requests made on or after the date (YYYY-MM-DD, local time)
  --until <date>  requests made before the date
  --here          only the sessions of this directory
  --config-dir    the Claude config directory (default: $CLAUDE_CONFIG_DIR, else ~/.claude)
  --json          the numbers as JSON

Every project of the config directory is read, and an answer of the model is counted once.
Dollars are list prices of the API, to compare models and days: a subscription is not billed by them.
`;
const VALUES = { '--days': 'days', '--since': 'since', '--until': 'until', '--config-dir': 'dir' };
const DAYS = 7;
const SHOWN = 5;
const PLACE = 40;
// Tool results are most of a transcript and carry no token counts.
const UNREAD = { results: false };

export function run(argv) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const configDir = options.dir ?? defaultConfigDir();
    const range = { since: options.since, until: options.until ?? Infinity };
    const summary = summarize(load(options, configDir), range);
    const text = options.json
      ? JSON.stringify({ configDir, ...summary }, null, 2)
      : render(summary, configDir).join('\n');
    process.stdout.write(`${text}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    process.stderr.write(`ckit usage: ${error.message}\n${error.code === 2 ? USAGE : ''}`);
    return error.code;
  }
}

function parseArgs(argv) {
  const options = { days: null, since: null, until: null, dir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--here') options.here = true;
    else if (VALUES[arg]) {
      if (argv[i + 1] === undefined) throw new Stop(`${arg} needs a value`, 2);
      options[VALUES[arg]] = argv[++i];
    } else throw new Stop(`unknown ${arg.startsWith('-') ? 'option' : 'argument'} "${arg}"`, 2);
  }
  if (options.days !== null && !/^[1-9]\d{0,3}$/.test(options.days))
    throw new Stop('--days needs a number of days', 2);
  if (options.days !== null && options.since !== null)
    throw new Stop('--days and --since both name the first day: give one of them', 2);
  const until = dateOf(options.until, '--until');
  const since = dateOf(options.since, '--since') ?? daysBefore(until, Number(options.days ?? DAYS));
  if (until !== null && since >= until) throw new Stop('--since must be before --until', 2);
  return { ...options, since, until };
}

// Whole days of the calendar, so a change of the clocks moves nothing. Today counts as a day.
function daysBefore(until, days) {
  const end = until === null ? new Date() : new Date(until);
  const back = until === null ? days - 1 : days;
  return new Date(end.getFullYear(), end.getMonth(), end.getDate() - back).getTime();
}

// Oldest file first: an answer that a later session repeats is counted where it was given.
function load(options, configDir) {
  const all = listTranscripts(configDir).sort((a, b) => a.mtimeMs - b.mtimeMs);
  if (!all.length) throw new Stop(`no transcript under ${path.join(configDir, 'projects')}`, 1);
  const here = options.here ? sessionsHere() : null;
  const seen = new Set();
  const sessions = [];
  for (const entry of all) {
    // A file last written before the range holds no request of it.
    if (entry.mtimeMs < options.since) continue;
    const head = headOf(entry.file);
    if (options.until !== null && head.startedAt !== null && head.startedAt >= options.until)
      continue;
    if (here && !(head.cwd && here(head.cwd))) continue;
    sessions.push(read(entry, head, seen));
  }
  return sessions;
}

// Agents first: an older Claude Code kept their answers in the transcript of the session too.
function read({ id, file }, head, seen) {
  const agents = agentsOf(file).map(({ file: own, meta }) => ({
    type: meta.agentType ?? 'agent',
    calls: callsOf(readEvents(own, UNREAD), seen).calls.map(atEffort(meta.effort ?? null)),
  }));
  const project = head.cwd ?? path.basename(path.dirname(file));
  const own = ownCallsOf(modelCallsOf(file), seen);
  return { id, project, agents, own, ...callsOf(readEvents(file, UNREAD), seen) };
}

// An agent whose answers name no effort ran at the one Claude Code noted when it started.
const atEffort = (noted) => (call) => (call.effort || !noted ? call : { ...call, effort: noted });

// A session that began in a scratch folder has a long path: its end says which one.
function place(dir) {
  const text = tilde(dir);
  return text.length > PLACE ? `…${text.slice(1 - PLACE)}` : text;
}

const whole = (number) => Math.round(number).toLocaleString('en-US');
const many = (number, noun) => `${whole(number)} ${noun}${number === 1 ? '' : 's'}`;
const tenth = { minimumFractionDigits: 1, maximumFractionDigits: 1 };

function tokens(number) {
  if (number >= 999500) return `${(number / 1e6).toLocaleString('en-US', tenth)}M`;
  return number >= 1000 ? `${Math.round(number / 1000)}K` : String(Math.round(number));
}

function usd(number) {
  if (number >= 100) return `$${whole(number)}`;
  return `$${number.toFixed(number >= 1 || number === 0 ? 2 : 3)}`;
}

function period({ since, until }) {
  const from = dayOf(since);
  const to = dayOf((until ?? Date.now()) - 1);
  return from === to ? from : `${from} to ${to}`;
}

// Without a price for any model the shares are of tokens: a report of zeros says nothing.
function measure(total) {
  const priced = total.usd > 0;
  return {
    unit: priced ? 'cost' : 'tokens',
    of: (part, all = total) => (priced ? share(part.usd, all.usd) : share(part.tokens, all.tokens)),
    amount: (part) => (priced ? usd(part.usd) : `${tokens(part.tokens)} tokens`),
    each: (part, times) =>
      priced ? usd(part.usd / times) : `${tokens(part.tokens / times)} tokens`,
  };
}

const mainOf = (rows) => ({
  usd: rows.reduce((total, part) => total + part.usd, 0),
  tokens: rows.reduce((total, part) => total + part.tokens, 0),
});

function render(summary, configDir) {
  const { total } = summary;
  const title = `ckit usage: ${period(summary)} · ${many(summary.sessions, 'session')} under ${tilde(configDir)}`;
  if (!total.requests) return [title, 'no answer of the model is recorded in these days'];
  const by = measure(total);
  const parts = [
    `input ${tokens(total.input)}`,
    `output ${tokens(total.output)}`,
    `cache read ${tokens(total.cacheRead)}`,
    `cache write ${tokens(total.cacheWrite)}`,
  ];
  const sums = [many(total.requests, 'request'), `${tokens(total.tokens)} tokens`];
  const lines = [
    title,
    row('total', join([...sums, total.usd > 0 ? `${usd(total.usd)} at list prices` : ''])),
    row('', join(parts)),
  ];
  const listed = (label, texts) =>
    texts.forEach((text, index) => lines.push(row(index ? '' : label, text)));
  listed('by day', summary.days.map(dayText));
  listed('by model', summary.models.map(modelText(total, by)));
  const named = (rows, all) =>
    rows.map((part) => `${part.key ?? 'not recorded'} ${by.of(part, all)}`);
  lines.push(row('by effort', `of the ${by.unit}: ${join(named(summary.efforts))}`));
  if (summary.modes.length)
    lines.push(
      row(
        'by mode',
        `of the ${by.unit} on the main thread: ${join(named(summary.modes, mainOf(summary.modes)))}`,
      ),
    );
  if (summary.agents.requests) listed('agents', agentTexts(summary.agents, by));
  if (summary.own.requests) listed('own requests', ownTexts(summary.own, by));
  lines.push(row('context', contextText(summary.context)));
  if (summary.plans.approved) lines.push(row('plans', planText(summary.plans)));
  lines.push(
    row(
      'by project',
      shown(summary.projects, (part) => `${place(part.key)} ${by.of(part)}`),
    ),
  );
  listed('top sessions', summary.top.map(sessionText(by)));
  if (summary.recorded.usd > 0) lines.push(row('claude code', recordedText(summary.recorded)));
  if (summary.unpriced.requests) lines.push(row('note', unpricedText(summary.unpriced)));
  return lines;
}

const capped = (rows, text) => [
  ...rows.slice(0, SHOWN).map(text),
  ...(rows.length > SHOWN ? [`${rows.length - SHOWN} more`] : []),
];

const shown = (rows, text) => join(capped(rows, text));

const dayText = ({ key, requests, tokens: read, usd: cost }) =>
  join([key, many(requests, 'request'), `${tokens(read)} tokens`, cost > 0 ? usd(cost) : '']);

const modelText = (total, by) => (part) =>
  join([
    short(part.key),
    `${share(part.requests, total.requests)} of the requests`,
    `${by.of(part)} of the ${by.unit}`,
    `${tokens(part.tokens)} tokens`,
    priceOf(part.key) ? `${usd(part.usd / part.requests)} a request` : 'no list price',
  ]);

function agentTexts(agents, by) {
  const runs = agents.rows.reduce((total, part) => total + part.runs, 0);
  const head = join([
    `${by.of(agents)} of the ${by.unit}`,
    `${many(agents.requests, 'request')} in ${many(runs, 'run')}`,
  ]);
  const rows = capped(
    agents.rows,
    (part) => `${part.type} on ${ranOn(part)} ×${part.runs} · ${by.each(part, part.runs)} a run`,
  );
  return [head, ...rows];
}

const ranOn = ({ model, effort }) => `${short(model)} at ${effort ?? 'unrecorded effort'}`;

// What Claude Code asked the model for on its own: `compact` is the summary of a compaction.
function ownTexts(own, by) {
  const head = join([`${by.of(own)} of the ${by.unit}`, many(own.requests, 'request')]);
  const rows = capped(
    own.rows,
    (part) =>
      `${part.source ?? 'unnamed'} on ${ranOn(part)} ×${part.requests} · ${by.each(part, part.requests)} a request`,
  );
  return [head, ...rows];
}

const contextText = ({ mean, start, compactions }) =>
  join([
    mean === null ? '' : `a request of the main thread reads ${tokens(mean)} tokens on average`,
    start === null ? '' : `the first request of a session ${tokens(start)} (median)`,
    many(compactions, 'compaction'),
  ]);

const planText = ({ approved, context, requests, atMax }) =>
  join([
    `${whole(approved)} approved`,
    context === null ? '' : `${tokens(context)} tokens in the conversation when approved (median)`,
    requests
      ? `${share(atMax, requests)} of the ${many(requests, 'request')} that built them at effort max`
      : '',
  ]);

const sessionText = (by) => (session) =>
  join([
    session.id.slice(0, 8),
    session.day,
    place(session.project),
    many(session.requests, 'request'),
    by.amount(session),
  ]);

const recordedText = ({ sessions, usd: own, counted }) =>
  `priced the tokens it counted itself in ${many(sessions, 'session')} at ${usd(own)} · the list prices here give ${usd(counted)} for them`;

const unpricedText = ({ requests, models }) =>
  `${many(requests, 'request')} on a model without a list price, counted in tokens only: ${models.map(short).join(', ')}`;
