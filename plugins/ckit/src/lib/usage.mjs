// Token use of Claude Code sessions. An answer is written as one record per content block, each
// with the usage of the whole answer, so it is counted once, by its id.
import { SYNTHETIC } from './transcript.mjs';

// USD per million tokens: input, output, cache read, cache write kept 5 minutes and 1 hour.
// List prices, to compare models and periods: a subscription is not billed by them.
const PRICES = [
  ['claude-fable-5-2', [8, 40, 0.2, 10, 16]],
  ['claude-fable-5-1', [10, 50, 0.25, 12.5, 20]],
  ['claude-opus-5-5', [4, 20, 0.2, 5, 8]],
  ['claude-sonnet-5-5', [2, 10, 0.1, 2.5, 4]],
  ['claude-haiku-5-5', [0.1, 0.5, 0.01, 0.125, 0.2]],
  ['claude-opus-5', [5, 25, 0.5, 6.25, 10]],
  ['claude-opus-4-', [5, 25, 0.5, 6.25, 10]],
];
const SHOWN = 5;

export function priceOf(model) {
  return PRICES.find(([prefix]) => String(model ?? '').startsWith(prefix))?.[1] ?? null;
}

// Null for a model without a price: its tokens are counted, its cost is not guessed.
export function costOf(usage, model) {
  const price = priceOf(model);
  if (!price) return null;
  const hour = Math.min(usage.cacheWriteHour, usage.cacheWrite);
  const parts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite - hour, hour];
  return parts.reduce((total, tokens, index) => total + tokens * price[index], 0) / 1e6;
}

const isAnswer = (event) =>
  event.type === 'assistant' && event.usage && !event.error && event.model !== SYNTHETIC;

// The answers of one transcript, where a plan was approved or the context compacted, and what
// Claude Code counted itself. `seen` spans files: a session that continues another repeats it.
export function callsOf(events, seen = new Set()) {
  const calls = [];
  const marks = [];
  const own = new Set();
  let mode = null;
  let recorded = null;
  let continued = false;
  for (const event of events) {
    if (event.type === 'mode') mode = event.mode;
    else if (event.type === 'cost') recorded = event.models ?? recorded;
    else if (event.type === 'approved' || event.type === 'compact')
      marks.push({ type: event.type, at: event.at, before: calls.length });
    else if (isAnswer(event) && !own.has(event.id)) {
      own.add(event.id);
      if (seen.has(event.id)) continued ||= !event.side;
      else calls.push(callOf(event, mode));
      seen.add(event.id);
    }
  }
  return { calls, marks, recorded, continued };
}

// A request reads its new input, what it adds to the cache and what it takes from it.
function callOf({ at, side, model, effort, usage }, mode) {
  return {
    at,
    side,
    model,
    effort: effort ?? null,
    mode: side ? null : mode,
    ...usage,
    context: usage.input + usage.cacheWrite + usage.cacheRead,
    usd: costOf(usage, model),
  };
}

// What followed each approved plan: the requests up to the next turn in plan mode.
function buildsOf({ calls, marks }) {
  const approved = marks.filter((mark) => mark.type === 'approved');
  return approved.map((mark, index) => {
    const stop = approved[index + 1]?.before ?? calls.length;
    const built = [];
    for (const call of calls.slice(mark.before, stop)) {
      if (call.side) continue;
      if (call.mode === 'plan' && built.length) break;
      built.push(call);
    }
    return {
      at: mark.at,
      context: calls.slice(0, mark.before).findLast((call) => !call.side)?.context ?? null,
      requests: built.length,
      atMax: built.filter((call) => call.effort === 'max').length,
    };
  });
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const tokensOf = (call) => call.context + call.output;
const usdOf = (calls) => sum(calls.map((call) => call.usd ?? 0));

function median(values) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
}

function rowsBy(calls, keyOf) {
  const rows = new Map();
  for (const call of calls) {
    const key = keyOf(call);
    const row = rows.get(key) ?? { key, requests: 0, tokens: 0, usd: 0 };
    row.requests++;
    row.tokens += tokensOf(call);
    row.usd += call.usd ?? 0;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
}

const two = (value) => String(value).padStart(2, '0');

// The day a request was made, in the time of this machine.
export function dayOf(ms) {
  const at = new Date(ms);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

function agentRows(runs) {
  const rows = new Map();
  for (const { type, calls } of runs) {
    if (!calls.length) continue;
    const [{ model, effort }] = calls;
    const key = [type, model, effort].join('\n');
    const row = rows.get(key) ?? { type, model, effort, runs: 0, requests: 0, tokens: 0, usd: 0 };
    row.runs++;
    row.requests += calls.length;
    row.tokens += sum(calls.map(tokensOf));
    row.usd += usdOf(calls);
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
}

// Claude Code keeps the tokens it counted for each model and what it priced them at. Its count
// does not cover every request of a session, so the prices are compared on its own tokens.
function recordedOf(sessions) {
  const kept = sessions.filter((session) => session.recorded?.length);
  const rows = kept.flatMap((session) => session.recorded).filter(({ model }) => priceOf(model));
  return {
    sessions: kept.length,
    usd: sum(rows.map((row) => row.usd)),
    counted: sum(rows.map((row) => costOf(row.usage, row.model))),
  };
}

function within({ since, until }) {
  return (item) => item.at >= since && item.at < until;
}

// The part of one session that lies in the range. Answers of an agent that an older Claude Code
// kept in the transcript of the session itself count as one run of an agent of no known kind.
function inRange(session, range) {
  const inside = within(range);
  const runs = session.agents.map((run) => ({ ...run, calls: run.calls.filter(inside) }));
  const strays = session.calls.filter((call) => call.side && inside(call));
  const main = session.calls.filter((call) => !call.side && inside(call));
  const agents = strays.length ? [...runs, { type: 'agent', calls: strays }] : runs;
  const all = [...main, ...agents.flatMap((run) => run.calls)];
  const first = session.continued ? null : session.calls.find((call) => !call.side);
  return {
    id: session.id,
    project: session.project,
    main,
    agents,
    all,
    usd: usdOf(all),
    recorded: session.recorded,
    start: first && inside(first) ? first.context : null,
    builds: buildsOf(session).filter(inside),
    compactions: session.marks.filter((mark) => mark.type === 'compact' && inside(mark)).length,
  };
}

const topOf = (sessions) =>
  sessions
    .map(({ id, project, usd, all }) => ({
      id,
      project,
      usd,
      requests: all.length,
      tokens: sum(all.map(tokensOf)),
      day: dayOf(all.reduce((least, call) => Math.min(least, call.at), Infinity)),
    }))
    .sort((a, b) => b.usd - a.usd || b.tokens - a.tokens)
    .slice(0, SHOWN);

// A session is `{ id, project, calls, marks, recorded, continued, agents: [{ type, calls }] }`.
export function summarize(sessions, { since = -Infinity, until = Infinity } = {}) {
  const range = { since, until };
  const active = sessions
    .map((session) => inRange(session, range))
    .filter((session) => session.all.length);
  const all = active.flatMap((session) => session.all);
  const main = active.flatMap((session) => session.main);
  const runs = active.flatMap((session) => session.agents);
  const side = runs.flatMap((run) => run.calls);
  const builds = active.flatMap((session) => session.builds);
  const unpriced = all.filter((call) => call.usd === null);
  const projects = active.flatMap((session) =>
    session.all.map((call) => ({ ...call, project: session.project })),
  );
  return {
    since: Number.isFinite(since) ? since : null,
    until: Number.isFinite(until) ? until : null,
    sessions: active.length,
    total: {
      requests: all.length,
      tokens: sum(all.map(tokensOf)),
      usd: usdOf(all),
      input: sum(all.map((call) => call.input)),
      output: sum(all.map((call) => call.output)),
      cacheRead: sum(all.map((call) => call.cacheRead)),
      cacheWrite: sum(all.map((call) => call.cacheWrite)),
    },
    unpriced: {
      requests: unpriced.length,
      models: [...new Set(unpriced.map((call) => call.model))].sort(),
    },
    recorded: recordedOf(active),
    days: rowsBy(all, (call) => dayOf(call.at)).sort((a, b) => a.key.localeCompare(b.key)),
    models: rowsBy(all, (call) => call.model),
    efforts: rowsBy(all, (call) => call.effort),
    modes: rowsBy(main, (call) => call.mode),
    agents: {
      requests: side.length,
      tokens: sum(side.map(tokensOf)),
      usd: usdOf(side),
      rows: agentRows(runs),
    },
    context: {
      mean: main.length ? Math.round(sum(main.map((call) => call.context)) / main.length) : null,
      start: median(active.map((session) => session.start)),
      compactions: sum(active.map((session) => session.compactions)),
    },
    plans: {
      approved: builds.length,
      context: median(builds.map((build) => build.context)),
      requests: sum(builds.map((build) => build.requests)),
      atMax: sum(builds.map((build) => build.atMax)),
    },
    projects: rowsBy(projects, (call) => call.project),
    top: topOf(active),
  };
}
