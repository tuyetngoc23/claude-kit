// ckit timing [session-id] [--last <n>] [--since <date>] [--until <date>] [--config-dir <dir>] [--json]
//   Where the time of Claude Code sessions went, read from their transcripts.
import path from 'node:path';
import { defaultConfigDir } from '../lib/claude-settings.mjs';
import { SESSION_ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import { agentRows, agentRun, analyze, STALLED_MS, summarize } from '../lib/timing.mjs';
import { agentsOf, headOf, listTranscripts, readEvents } from '../lib/transcript.mjs';
import { count, dateOf, join, row, sessionsHere, share, short, Stop } from './report.mjs';

const USAGE = `usage: ckit timing [session-id] [--last <n>] [--since <date>] [--until <date>] [--config-dir <dir>] [--json]

  session-id      a session of any directory: its id, or the first 8 characters or more of it
  --last <n>      the n most recent sessions of this directory
  --since <date>  sessions of this directory that began on or after the date (YYYY-MM-DD, local time)
  --until <date>  sessions of this directory that began before the date
  --config-dir    the Claude config directory (default: $CLAUDE_CONFIG_DIR, else ~/.claude)
  --json          the numbers as JSON

Without a session or a range: this session, or else the most recent session of this directory.
`;
const VALUES = { '--last': 'last', '--since': 'since', '--until': 'until', '--config-dir': 'dir' };
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHOWN = 5;

export function run(argv) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const sessions = select(options, options.dir ?? defaultConfigDir())
      .map(read)
      .sort((a, b) => a.start - b.start);
    const agents = agentRows(sessions.flatMap((session) => session.agents));
    const summary = { ...summarize(sessions), agents };
    const text = options.json
      ? JSON.stringify({ sessions: sessions.map(brief), summary }, null, 2)
      : render(summary, heading(sessions)).join('\n');
    process.stdout.write(`${text}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    process.stderr.write(`ckit timing: ${error.message}\n${error.code === 2 ? USAGE : ''}`);
    return error.code;
  }
}

function parseArgs(argv) {
  const options = { id: null, last: null, since: null, until: null, dir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (VALUES[arg]) {
      if (argv[i + 1] === undefined) throw new Stop(`${arg} needs a value`, 2);
      options[VALUES[arg]] = argv[++i];
    } else if (arg.startsWith('-')) throw new Stop(`unknown option "${arg}"`, 2);
    else if (options.id) throw new Stop('one session id at a time', 2);
    else options.id = arg;
  }
  if (options.last !== null && !/^[1-9]\d*$/.test(options.last))
    throw new Stop('--last needs a number of sessions', 2);
  return {
    ...options,
    last: options.last === null ? null : Number(options.last),
    since: dateOf(options.since, '--since'),
    until: dateOf(options.until, '--until'),
  };
}

function select(options, configDir) {
  const all = listTranscripts(configDir).sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (options.id) return [byId(options.id, all, configDir)];
  const ranged = [options.last, options.since, options.until].some((value) => value !== null);
  const current = ranged ? null : all.find((entry) => entry.id === sessionIdFromEnv());
  if (current) return [current];
  const found = ofThisDirectory(all, { ...options, last: options.last ?? (ranged ? null : 1) });
  if (found.length) return found;
  const where = `${SESSION_ROOT}${ranged ? ' in that range' : ''}`;
  throw new Stop(`no session of ${where} under ${configDir}`, 1);
}

function byId(id, all, configDir) {
  const exact = all.filter((entry) => entry.id === id);
  if (exact.length) return exact[0];
  const begun = all.filter((entry) => id.length >= 8 && entry.id.startsWith(id));
  if (begun.length === 1) return begun[0];
  const problem = begun.length
    ? `"${id}" begins ${begun.length} session ids: give more of it`
    : `no transcript of session "${id}" under ${configDir}`;
  throw new Stop(problem, 1);
}

// Newest first, so the few sessions `--last` asks for are found without opening every file.
function ofThisDirectory(all, { last, since, until }) {
  const inside = sessionsHere();
  const found = [];
  for (const entry of all) {
    if (since !== null && entry.mtimeMs < since) break;
    const head = headOf(entry.file);
    if (!head.cwd || !inside(head.cwd)) continue;
    const startedAt = head.startedAt ?? entry.mtimeMs;
    if ((since !== null && startedAt < since) || (until !== null && startedAt >= until)) continue;
    found.push(entry);
    if (last !== null && found.length >= last) break;
  }
  return found;
}

function read({ id, file }) {
  const session = { id, file, ...analyze(readEvents(file)) };
  session.agents = agentsOf(file).map((agent) =>
    agentRun(agent.meta, analyze(readEvents(agent.file), { side: true })),
  );
  return session;
}

const brief = ({ id, file, start, end, version, wall, requests, agents }) => ({
  id,
  file,
  start,
  end,
  version,
  wall,
  requests: requests.length,
  agents: agents.length,
});

const two = (value) => String(value).padStart(2, '0');

function stamp(ms) {
  const at = new Date(ms);
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${day} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

function heading(sessions) {
  const [first] = sessions;
  const last = sessions.at(-1);
  const active = sessions.filter((session) => session.requests.length);
  if (!active.length) return `ckit timing: ${count(sessions.length, 'session')} of ${SESSION_ROOT}`;
  const from = stamp(Math.min(...active.map((session) => session.start)));
  const to = stamp(Math.max(...active.map((session) => session.end)));
  if (sessions.length > 1) return `ckit timing: ${sessions.length} sessions · ${from} to ${to}`;
  const version = last.version ? ` · Claude Code ${last.version}` : '';
  return `ckit timing: session ${first.id.slice(0, 8)} · ${from} to ${to}${version}`;
}

export function span(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${two(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h${two(minutes % 60)}m`;
}

const named = (label, ms) => (ms > 0 ? `${label} ${span(ms)}` : '');

function render(summary, title) {
  const { wall, model, toolUse, cost } = summary;
  if (!model.requests) return [title, 'no answer of the model is recorded'];
  const waiting = wall.away + wall.questions + wall.permission;
  const working = wall.total - waiting - wall.stalled;
  const part = (label, ms) => (ms > 0 ? `${label} ${span(ms)} (${share(ms, working)})` : '');
  const parts = [
    part('model', wall.model),
    part('tools', wall.tools),
    part('agents', wall.agents),
    part('background work', wall.background),
    part('no answer', wall.unanswered),
    part('other', wall.other),
  ];
  const lines = [title, row('working', join([span(working), ...parts]))];
  const waits = [
    named('between turns', wall.away),
    named('questions and plan approval', wall.questions),
    named('permission prompts', wall.permission),
  ];
  if (waiting > 0) lines.push(row('waiting', join([`${span(waiting)} for you`, ...waits])));
  const answers = [
    count(model.requests, 'request'),
    `median ${span(model.medianMs)}`,
    `p90 ${span(model.p90Ms)}`,
    `longest ${span(model.longestMs)}`,
    thinking(model),
  ];
  lines.push(row('model', join(answers)));
  const efforts = summary.efforts.slice(0, 3).map(effortText(model.ms));
  lines.push(row('effort', join(efforts)));
  if (summary.plan.requests) lines.push(row('plan mode', planText(summary.plan, model.ms)));
  if (toolUse.requests) lines.push(row('tool use', toolUseText(toolUse, model.ms)));
  if (summary.tools.length) lines.push(row('tools', toolsText(summary.tools)));
  if (summary.unanswered || Object.keys(summary.errors).length)
    lines.push(row('no answer', unansweredText(summary)));
  if (summary.stalled)
    lines.push(
      row(
        'stalled',
        `${count(summary.stalled, 'step')} over ${span(STALLED_MS)}, ${span(wall.stalled)}: a closed session or a sleeping machine, counted nowhere else`,
      ),
    );
  if (summary.hooks.runs) lines.push(row('hooks', hooksText(summary.hooks)));
  if (summary.compaction.count)
    lines.push(
      row(
        'compaction',
        join([String(summary.compaction.count), named('waited', summary.compaction.ms)]),
      ),
    );
  if (summary.agents.length) lines.push(row('agents', agentsText(summary.agents)));
  summary.slowest.forEach((step, index) =>
    lines.push(row(index ? '' : 'slowest', stepText(step, summary.sessions > 1))),
  );
  lines.push(
    row('claude code', cost ? costText(cost, summary.sessions) : 'own totals not recorded'),
  );
  if (model.estimated)
    lines.push(
      row(
        'note',
        `the start of ${model.estimated} of ${model.requests} requests is estimated: the transcript has no record of the request`,
      ),
    );
  if (summary.open) lines.push(row('note', `tool calls without a result yet: ${summary.open}`));
  return lines;
}

function thinking(model) {
  if (!model.thinkingKnown) return 'thinking not recorded';
  const known =
    model.thinkingKnown < model.requests
      ? ` (known for ${model.thinkingKnown} of ${model.requests})`
      : '';
  return `thinking ${share(model.thinkingMs, model.thinkingOfMs)}${known}`;
}

const effortText =
  (modelMs) =>
  ({ model, effort, ms }) =>
    `${effort ?? 'not recorded'} on ${short(model)} ${share(ms, modelMs)}`;

const planText = (plan, modelMs) =>
  `${count(plan.requests, 'request')} · ${span(plan.ms)}, ${share(plan.ms, modelMs)} of the model time`;

function toolUseText(toolUse, modelMs) {
  const unclassified = toolUse.requests - toolUse.classified;
  return join([
    `${count(toolUse.requests, 'request')} with tool calls`,
    `one call in ${share(toolUse.single, toolUse.requests)}`,
    `lookups only in ${share(toolUse.lookups, toolUse.classified)}, ${share(toolUse.lookupMs, modelMs)} of the model time`,
    unclassified ? `${unclassified} not classified` : '',
  ]);
}

function toolsText(tools) {
  const calls = tools.reduce((total, tool) => total + tool.calls, 0);
  const shown = tools
    .slice(0, SHOWN)
    .map(({ name, calls: count, ms }) => `${name} ${count}${ms ? ` ${span(ms)}` : ''}`);
  const rest = tools.length > SHOWN ? `${tools.length - SHOWN} more` : '';
  return join([count(calls, 'call'), ...shown, rest]);
}

function unansweredText({ unanswered, wall, errors }) {
  const failed = Object.entries(errors).map(([status, count]) => `${status} ×${count}`);
  return join([
    unanswered
      ? `${count(unanswered, 'request')} retried, interrupted or failed, ${span(wall.unanswered)}`
      : '',
    failed.length ? `API errors ${failed.join(', ')}` : '',
  ]);
}

// Claude Code records a hook run that printed something, and the hooks of Stop.
function hooksText({ runs, ms, slowest }) {
  const script = /([^/\\\s]+)\s*$/.exec(slowest.command)?.[1] ?? 'hook';
  return join([
    `${count(runs, 'recorded run')}, ${span(ms)} in total`,
    `slowest ${span(slowest.ms)} ${script}`,
  ]);
}

function agentsText(rows) {
  const runs = rows.reduce((total, agent) => total + agent.runs, 0);
  const ms = rows.reduce((total, agent) => total + agent.ms, 0);
  const shown = rows
    .slice(0, 3)
    .map(
      (agent) =>
        `${agent.type} on ${short(agent.model)} at ${agent.effort ?? 'unrecorded effort'} ×${agent.runs} avg ${span(agent.ms / agent.runs)}`,
    );
  return join([`${count(runs, 'run')}, ${span(ms)}`, ...shown]);
}

const hinted = ({ name, hint }) =>
  hint ? `: ${FILE_TOOLS.has(name) ? path.basename(hint) : hint.slice(0, 60)}` : '';

function stepText(step, many) {
  const where = many && step.session ? ` [${step.session.slice(0, 8)}]` : '';
  if (step.kind === 'call') return `${step.name} ${span(step.ms)}${hinted(step)}${where}`;
  const thought = step.thinkingMs ? ` (thinking ${span(step.thinkingMs)})` : '';
  const then = step.next ? `then ${step.next.name}${hinted(step.next)}` : 'then the answer';
  return `model ${span(step.ms)}${thought}, ${then}${where}`;
}

function costText(cost, sessions) {
  const partial =
    cost.sessions < sessions ? ` (recorded for ${cost.sessions} of ${sessions} sessions)` : '';
  return `${join([
    `API ${span(cost.apiMs)} with agents and helper calls`,
    `tools ${span(cost.toolMs)}`,
    `wall ${span(cost.wallMs)}`,
    `$${cost.usd.toFixed(2)}`,
  ])}${partial}`;
}
