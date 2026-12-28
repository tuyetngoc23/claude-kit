// Where the time of a Claude Code session went. Transcript events become intervals (the model,
// tools, agents, waiting for the user); a moment nothing covers goes to whatever ended the wait.
import { programName } from './heavy.mjs';
import { parseShell } from './shell.mjs';

// A step that took longer than this was not at work: the machine slept or the link hung.
export const STALLED_MS = 15 * 60 * 1000;
const SYNTHETIC = '<synthetic>';
const ACTIVITY = new Set(['request', 'assistant', 'result', 'prompt']);
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const LOOKUP_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
// Highest first: where intervals overlap, the time goes to the kind named earlier.
const KINDS = ['model', 'unanswered', 'tools', 'agents', 'questions', 'permission', 'stalled'];
// What ended a wait says what the wait was: the user came back, or a background task finished.
const WAITS = { human: 'away', 'task-notification': 'background' };
const GAPS = ['away', 'background', 'other'];

const READERS = new Set(
  `cat head tail tac rev nl wc sort uniq cut tr fold column comm diff cmp grep egrep fgrep rg ugrep
  ag zcat zgrep ls tree stat file du df pwd cd echo printf which type basename dirname realpath
  readlink jq yq awk gawk date seq test [ [[ true false : read export set local declare unset
  sha256sum sha1sum md5sum shasum xxd od hexdump strings printenv id whoami uname hostname ps pgrep
  lsof nproc free uptime fd fdfind`.split(/\s+/),
);
// Words that run nothing themselves: the header or the end of a loop or a condition.
const INERT = new Set(['for', 'case', 'select', 'in', 'done', 'fi', 'esac', '}']);
// Words the command comes after; an option of theirs with a value takes the next word as well.
const BEFORE = new Set(
  `do then else elif if while until time ! { command builtin env nice nohup timeout
  xargs`.split(/\s+/),
);
const VALUE_FLAGS = new Set(['-n', '-I', '-P', '-L', '-d', '-s', '-E', '-u', '-k']);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const SED_IN_PLACE = /^(-[a-zA-Z]*[iI]|--in-place)/;
const FIND_WRITES = new Set(['-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const READ_VERBS = {
  git: new Set(
    `status log diff show rev-parse rev-list ls-files ls-tree blame grep describe cat-file shortlog
    merge-base for-each-ref show-ref name-rev check-ignore whatchanged`.split(/\s+/),
  ),
  ckit: new Set(['reuse', 'doctor', 'policy', 'timing', 'cache']),
};

// Null: a call this cannot classify. A lookup reads and changes nothing; the rule is a statistic
// about how a session works, not a safety check.
export function isLookup(call) {
  if (LOOKUP_TOOLS.has(call.name)) return true;
  if (call.name === 'PowerShell') return null;
  return call.name === 'Bash' ? readsOnly(call.command) : false;
}

// A caller may know more: `also(program, args)` names further programs that only read, and
// `outside(target)` a redirect target that is no file of the project.
export function readsOnly(command, { also, outside } = {}) {
  let commands;
  try {
    commands = parseShell(String(command ?? ''));
  } catch {
    return false;
  }
  return commands.length > 0 && commands.every((cmd) => commandReads(cmd, { also, outside }));
}

// The same for one command of a line that is parsed already.
export function commandReads(cmd, { also, outside } = {}) {
  const writes = (redirect) => writesFile(redirect) && !outside?.(redirect.target);
  return !cmd.redirects.some(writes) && reads(cmd.argv.map(textOf), also);
}

const textOf = (word) => word.text;

// `2>&1` and `> /dev/null` write no file.
export function writesFile({ op, target }) {
  if (!op.includes('>')) return false;
  return target.text !== '/dev/null' && !(op.endsWith('&') && /^(\d+|-)$/.test(target.text));
}

// The program a command runs, behind its assignments and the words a command comes after.
// `at` is where it stands among `words`; a command of assignments only has no program.
export function commandHead(words) {
  let rest = words;
  for (;;) {
    while (rest.length && ASSIGNMENT.test(rest[0])) rest = rest.slice(1);
    if (!rest.length) return { program: null, args: [], at: words.length };
    const program = programName(rest[0]);
    if (!BEFORE.has(program))
      return { program, args: rest.slice(1), at: words.length - rest.length };
    rest = rest.slice(1);
    while (rest.length && rest[0].startsWith('-'))
      rest = rest.slice(VALUE_FLAGS.has(rest[0]) ? 2 : 1);
    if (program === 'timeout') rest = rest.slice(1);
  }
}

function reads(words, also) {
  const { program, args } = commandHead(words);
  return program === null || readerProgram(program, args, also);
}

function readerProgram(program, args, also) {
  if (also?.(program, args)) return true;
  if (program === 'sed') return !args.some((arg) => SED_IN_PLACE.test(arg));
  if (program === 'find') return findReads(args, also);
  if (READ_VERBS[program]) return READ_VERBS[program].has(verbOf(args));
  return READERS.has(program) || INERT.has(program);
}

// `find … -exec grep -l x {} +` is a lookup as long as the program it runs is one.
function findReads(args, also) {
  for (let i = 0; i < args.length; i++) {
    if (FIND_WRITES.has(args[i])) return false;
    if (!FIND_RUNS.has(args[i])) continue;
    let end = args.findIndex((arg, at) => at > i && (arg === ';' || arg === '+'));
    if (end < 0) end = args.length;
    if (!reads(args.slice(i + 1, end), also)) return false;
    i = end;
  }
  return true;
}

// The first word that is not an option; `git -C <dir>` and `git -c <setting>` take a value.
function verbOf(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-C' || args[i] === '-c') i++;
    else if (!args[i].startsWith('-')) return args[i];
  }
  return '';
}

// One session, or with `side` one subagent, whose records are all marked as a side chain.
export function analyze(events, { side = false } = {}) {
  const state = collect(events.filter((event) => event.side === undefined || event.side === side));
  const requests = [...state.groups.values()].map((group) => toRequest(group, state.sent));
  const calls = [];
  let open = 0;
  for (const group of state.groups.values()) {
    const done = group.calls
      .map((call) => ({ call, result: state.results.get(call.id) }))
      .filter(({ result }) => result);
    open += group.calls.length - done.length;
    // A call can sit behind the prompt of another call of the same answer: that wait is the user's.
    const asked = done.filter(({ call, result }) => waitOf(call, result));
    const decided = Math.max(group.end, ...asked.map(({ result }) => result.at));
    for (const { call, result } of done) calls.push(toCall(call, result, group.end, decided));
  }
  const lost = unanswered(state);
  const intervals = [
    ...requests.map((request) => ({
      from: request.start,
      to: request.start + request.ms,
      kind: request.stalled ? 'stalled' : 'model',
    })),
    ...calls.map((call) => ({ from: call.start, to: call.start + call.ms, kind: call.kind })),
    ...lost,
  ];
  const [start, end] = extent(state.activity);
  return {
    start,
    end,
    version: state.version,
    wall: { total: end - start, ...partition(intervals, state.markers, start, end) },
    requests,
    calls,
    unanswered: lost.filter((interval) => interval.kind === 'unanswered').length,
    stalled: intervals.filter((interval) => interval.kind === 'stalled').length,
    open,
    errors: state.errors,
    hooks: state.hooks,
    compactions: state.compactions,
    cost: state.cost,
  };
}

function collect(events) {
  const state = {
    sent: new Map(),
    results: new Map(),
    groups: new Map(),
    markers: [],
    activity: [],
    hooks: [],
    compactions: [],
    errors: [],
    cost: null,
    version: null,
  };
  let mode = null;
  let previous = null;
  for (const event of events) {
    if (event.type === 'mode') mode = event.mode;
    else if (event.type === 'cost') state.cost = event;
    else if (event.type === 'compact') state.compactions.push(event);
    else if (event.type === 'hooks')
      state.hooks.push(...event.runs.filter((run) => Number.isFinite(run.ms)));
    else if (event.type === 'notice') state.markers.push({ at: event.at, kind: 'background' });
    else if (event.type === 'request')
      state.sent.set(event.id, { at: event.at, mode, source: event.source });
    else if (event.type === 'result') for (const id of event.ids) state.results.set(id, event);
    else if (event.type === 'prompt' && WAITS[event.from])
      state.markers.push({ at: event.at, kind: WAITS[event.from] });
    else if (event.type === 'assistant') {
      state.version ??= event.version;
      if (event.error) state.errors.push(event.error);
      else if (event.model !== SYNTHETIC) addBlock(state.groups, event, mode, previous);
    }
    if (!ACTIVITY.has(event.type)) continue;
    state.activity.push(event.at);
    previous = event.at;
  }
  return state;
}

function addBlock(groups, event, mode, previous) {
  if (!groups.has(event.id))
    groups.set(event.id, {
      ref: event.ref,
      first: event.at,
      end: event.at,
      previous,
      mode,
      model: event.model,
      effort: event.effort,
      thinkingMs: 0,
      calls: [],
    });
  const group = groups.get(event.id);
  group.first = Math.min(group.first, event.at);
  group.end = Math.max(group.end, event.at);
  group.thinkingMs =
    group.thinkingMs === null || event.thinkingMs === null
      ? null
      : group.thinkingMs + event.thinkingMs;
  for (const call of event.calls) group.calls.push({ ...call, at: event.at });
}

function toRequest(group, sent) {
  const from = sent.get(group.ref);
  // A transcript without request records: the step before, unless that was logged later.
  const start = from ? from.at : Math.min(group.previous ?? group.first, group.first);
  const lookups = group.calls.map(isLookup);
  const [first] = group.calls;
  const ms = Math.max(0, group.end - start);
  return {
    start,
    ms,
    stalled: ms > STALLED_MS,
    estimated: !from,
    mode: (from ?? group).mode,
    model: group.model,
    effort: group.effort,
    thinkingMs: group.thinkingMs,
    calls: group.calls.length,
    lookup: !lookups.length || lookups.includes(null) ? null : lookups.every(Boolean),
    next: first ? { name: first.name, hint: first.hint } : null,
  };
}

// The wait a call added once the answer was complete, permission check and hooks included. A
// call written early in a long answer would otherwise be charged for the rest of that answer.
function toCall(call, result, answered, decided) {
  const waits = waitOf(call, result);
  const start = waits ? answered : decided;
  const ms = Math.max(0, result.at - start);
  // No tool runs this long: the session was closed or the machine slept before the result came.
  const own = AGENT_TOOLS.has(call.name) ? 'agents' : ms > STALLED_MS ? 'stalled' : 'tools';
  return { name: call.name, hint: call.hint, start, ms, kind: waits ?? own };
}

// A call that waited for the user: a question, a plan to approve, or a permission prompt.
function waitOf(call, result) {
  if (QUESTION_TOOLS.has(call.name)) return 'questions';
  return String(result.by ?? '').startsWith('user') ? 'permission' : null;
}

// A request no answer refers to was retried, interrupted or failed. It lasted until the next
// thing the session did; other senders (a subagent logged in the same file) are not judged.
function unanswered(state) {
  const answered = new Set([...state.groups.values()].map((group) => group.ref));
  const sources = new Set();
  for (const [id, request] of state.sent) if (answered.has(id)) sources.add(request.source);
  const times = [...state.activity].sort((a, b) => a - b);
  const found = [];
  for (const [id, request] of state.sent) {
    if (answered.has(id) || (sources.size && !sources.has(request.source))) continue;
    const next = times.find((at) => at > request.at);
    if (next === undefined) continue;
    const kind = next - request.at > STALLED_MS ? 'stalled' : 'unanswered';
    found.push({ from: request.at, to: next, kind });
  }
  return found;
}

function extent(values) {
  let [low, high] = [Infinity, -Infinity];
  for (const value of values) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return values.length ? [low, high] : [0, 0];
}

// Splits [start, end] among the kinds, each moment counted once.
export function partition(intervals, markers, start, end) {
  const wall = Object.fromEntries([...KINDS, ...GAPS].map((kind) => [kind, 0]));
  const edges = [{ at: end, kind: null, step: 0 }];
  for (const { from, to, kind } of intervals) {
    const [a, b] = [Math.max(from, start), Math.min(to, end)];
    if (b > a) edges.push({ at: a, kind, step: 1 }, { at: b, kind, step: -1 });
  }
  edges.sort((a, b) => a.at - b.at);
  const waits = [...markers].sort((a, b) => a.at - b.at);
  const active = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  let cursor = start;
  for (const edge of edges) {
    if (edge.at > cursor) {
      const top = KINDS.find((kind) => active[kind] > 0);
      if (top) wall[top] += edge.at - cursor;
      else splitGap(wall, waits, cursor, edge.at);
      cursor = edge.at;
    }
    if (edge.kind) active[edge.kind] += edge.step;
  }
  return wall;
}

// A gap nothing covers: up to the prompt or the notice that ended a wait it is that wait, and
// what follows (hooks, building the next request, compaction) is the harness.
function splitGap(wall, waits, from, to) {
  let cursor = from;
  for (const wait of waits) {
    if (wait.at <= cursor || wait.at > to) continue;
    wall[wait.kind] += wait.at - cursor;
    cursor = wait.at;
  }
  wall.other += to - cursor;
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const byMs = (a, b) => b.ms - a.ms;

// Between the two nearest ranks, so the median of two values is their mean; whole milliseconds.
function quantile(sorted, share) {
  if (!sorted.length) return 0;
  const position = (sorted.length - 1) * share;
  const low = Math.floor(position);
  const high = Math.min(low + 1, sorted.length - 1);
  return Math.round(sorted[low] + (sorted[high] - sorted[low]) * (position - low));
}

// The numbers `ckit timing` prints, over one session or several. Each session may carry an `id`.
export function summarize(sessions) {
  const requests = sessions.flatMap((session) => session.requests).filter((r) => !r.stalled);
  const durations = requests.map((request) => request.ms).sort((a, b) => a - b);
  const timed = requests.filter((request) => request.thinkingMs !== null);
  const calling = requests.filter((request) => request.calls > 0);
  const classified = calling.filter((request) => request.lookup !== null);
  const lookups = classified.filter((request) => request.lookup);
  const plan = requests.filter((request) => request.mode === 'plan');
  const wall = {};
  for (const session of sessions)
    for (const [kind, ms] of Object.entries(session.wall)) wall[kind] = (wall[kind] ?? 0) + ms;
  const errors = {};
  for (const status of sessions.flatMap((session) => session.errors))
    errors[status] = (errors[status] ?? 0) + 1;
  const compactions = sessions.flatMap((session) => session.compactions);
  return {
    sessions: sessions.length,
    start: extent(sessions.map((session) => session.start))[0],
    end: extent(sessions.map((session) => session.end))[1],
    wall,
    model: {
      requests: requests.length,
      ms: sum(durations),
      medianMs: quantile(durations, 0.5),
      p90Ms: quantile(durations, 0.9),
      longestMs: durations.at(-1) ?? 0,
      thinkingMs: sum(timed.map((request) => request.thinkingMs)),
      thinkingOfMs: sum(timed.map((request) => request.ms)),
      thinkingKnown: timed.length,
      estimated: requests.filter((request) => request.estimated).length,
    },
    efforts: effortRows(requests),
    plan: { requests: plan.length, ms: sum(plan.map((request) => request.ms)) },
    toolUse: {
      requests: calling.length,
      single: calling.filter((request) => request.calls === 1).length,
      classified: classified.length,
      lookups: lookups.length,
      lookupMs: sum(lookups.map((request) => request.ms)),
    },
    tools: toolRows(sessions.flatMap((session) => session.calls)),
    unanswered: sum(sessions.map((session) => session.unanswered)),
    stalled: sum(sessions.map((session) => session.stalled)),
    open: sum(sessions.map((session) => session.open)),
    errors,
    hooks: hookTotals(sessions.flatMap((session) => session.hooks)),
    compaction: {
      count: compactions.length,
      ms: sum(compactions.map((compaction) => compaction.ms ?? 0)),
    },
    slowest: sessions
      .flatMap((session) => stepsOf(session).sort(byMs).slice(0, 5))
      .sort(byMs)
      .slice(0, 5),
    cost: costTotals(sessions),
  };
}

function effortRows(requests) {
  const rows = new Map();
  for (const { model, effort, ms } of requests) {
    const key = `${model}\n${effort}`;
    const row = rows.get(key) ?? { model, effort, requests: 0, ms: 0 };
    row.requests++;
    row.ms += ms;
    rows.set(key, row);
  }
  return [...rows.values()].sort(byMs);
}

// A call that waited for the user says nothing about the tool, so its time is left out.
function toolRows(calls) {
  const rows = new Map();
  for (const call of calls) {
    const row = rows.get(call.name) ?? { name: call.name, calls: 0, ms: 0 };
    row.calls++;
    if (call.kind === 'tools' || call.kind === 'agents') row.ms += call.ms;
    rows.set(call.name, row);
  }
  return [...rows.values()].sort((a, b) => b.ms - a.ms || b.calls - a.calls);
}

function hookTotals(runs) {
  const slowest = runs.reduce((top, run) => (top && top.ms >= run.ms ? top : run), null);
  return { runs: runs.length, ms: sum(runs.map((run) => run.ms)), slowest };
}

function stepsOf(session) {
  const answers = session.requests
    .filter((request) => !request.stalled)
    .map(({ ms, thinkingMs, next }) => ({ kind: 'model', ms, thinkingMs, next }));
  const work = session.calls
    .filter((call) => call.kind === 'tools' || call.kind === 'agents')
    .map(({ ms, name, hint }) => ({ kind: 'call', ms, name, hint }));
  return [...answers, ...work].map((step) => ({ ...step, session: session.id ?? null }));
}

// Claude Code writes its own totals when a session ends; an open session has none yet.
function costTotals(sessions) {
  const known = sessions.map((session) => session.cost).filter(Boolean);
  if (!known.length) return null;
  const add = (key) => sum(known.map((cost) => cost[key] ?? 0));
  return {
    sessions: known.length,
    apiMs: add('apiMs'),
    toolMs: add('toolMs'),
    wallMs: add('wallMs'),
    usd: add('usd'),
  };
}

// One subagent, from its own transcript and the note Claude Code keeps beside it.
export function agentRun(meta, session) {
  const [most] = effortRows(session.requests);
  return {
    type: meta.agentType ?? 'agent',
    model: most?.model ?? meta.model ?? null,
    effort: most?.effort ?? null,
    ms: session.wall.total,
    requests: session.requests.length,
  };
}

export function agentRows(runs) {
  const rows = new Map();
  for (const { type, model, effort, ms, requests } of runs) {
    const key = [type, model, effort].join('\n');
    const row = rows.get(key) ?? { type, model, effort, runs: 0, ms: 0, requests: 0 };
    row.runs++;
    row.ms += ms;
    row.requests += requests;
    rows.set(key, row);
  }
  return [...rows.values()].sort(byMs);
}
