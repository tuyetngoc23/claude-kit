// With policy.otherCheckouts "clones": one hook event runs here for the directory the session
// started in, and in a worker for each other clone the call works in. Their answers become one.
import { Worker } from 'node:worker_threads';
import { placesOf } from '../src/lib/checkout-places.mjs';
import { GIT_ROOT, ROOT } from '../src/lib/root.mjs';
import { collect, halt, isHalt, shortPath } from './hook-output.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
const WORKER = new URL('./checkout-worker.mjs', import.meta.url);
// The guard answers within the ten seconds of its hook; a queue may hold a call back for long.
const GUARD_MS = 7000;
// How long a handler that was told to stop gets to leave its wait.
const HALT_MS = 2000;
// A visit only moves a ticket on: it never waits for another session.
const VISIT_MS = 5000;
const RANK = { deny: 3, ask: 2, allow: 1 };
const NAMES = { guard: 'session guard', queue: 'session queue' };
const GIT_WORD = /\bgit(\.exe)?\b/i;

const thread = (options) => new Worker(WORKER, options);

// The other clones an event has to be handled for: those a shell line or an edit works in.
export function guestsOf(kind, input) {
  const tool = input?.tool_name;
  if (!TOOL_EVENTS.has(input?.hook_event_name)) return [];
  if (!EDIT_TOOLS.has(tool) && tool !== 'Bash') return [];
  const about = { root: ROOT, gitRoot: GIT_ROOT ?? ROOT, cwd: input.cwd || ROOT };
  return placesOf(tool, input.tool_input, { ...about, forQueue: kind === 'queue' });
}

// Resolves with undefined when `promise` takes longer than `ms`.
async function within(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

// The handler of this thread as one of the runs. `answer` never rejects.
function own(input, main) {
  const answer = collect(() => main.run(input)).then(
    (outputs) => ({ outputs }),
    (error) => (isHalt(error) ? { halted: true } : { thrown: error }),
  );
  const stop = async () => {
    halt();
    await within(answer, HALT_MS);
    await Promise.resolve(main.tidy?.(input)).catch(() => null);
  };
  return { answer, stop, end: () => null };
}

// The same event in a thread whose root is `place`. Its text output is not the hook's answer,
// so it is kept off the hook's stdout.
function guest(kind, input, place, { budgetMs, start, env, visit = false }) {
  const own = { ...env, CLAUDE_KIT_ROOT: place, CLAUDE_KIT_AWAY_FROM: ROOT };
  const worker = start({ env: own, workerData: { kind, input, visit }, stdout: true });
  worker.stdout?.resume();
  let timer = null;
  const answer = new Promise((resolve) => {
    worker.once('message', resolve);
    worker.once('error', (error) => resolve({ error: error?.message ?? String(error) }));
    worker.once('exit', (code) => resolve({ error: `its thread ended early (code ${code})` }));
    if (budgetMs)
      timer = setTimeout(resolve, budgetMs, { error: `no answer within ${budgetMs / 1000} s` });
  }).finally(() => clearTimeout(timer));
  // A hook that left a thread running would not end.
  const end = () => worker.terminate().catch(() => null);
  const stop = async () => {
    worker.postMessage('halt');
    await within(answer, HALT_MS);
  };
  return { answer, stop, end, visit };
}

const decides = (answer) =>
  (answer.outputs ?? []).some((output) => RANK[output?.hookSpecificOutput?.permissionDecision] > 1);

// Every answer, in the order of `runs`. Where a call may wait, the first refusal or question ends
// it: the runs that still wait are stopped, and a stopped run has answered nothing.
async function gather(runs, racing) {
  const answers = runs.map(() => null);
  const open = new Set(runs.keys());
  await new Promise((resolve) => {
    runs.forEach((run, at) =>
      run.answer.then((answer) => {
        if (!open.delete(at)) return;
        answers[at] = answer;
        // A visit has no say in the call, so what it answers ends no wait either.
        const decided = racing && !run.visit && decides(answer);
        if (!open.size || answer.thrown || decided) resolve();
      }),
    );
  });
  const late = [...open];
  open.clear();
  await Promise.all(late.map((at) => runs[at].stop()));
  await Promise.all(runs.map((run) => run.end()));
  return answers.map((answer) => answer ?? { halted: true });
}

// A git write the guard could not judge for a clone is the user's to allow, and refused where
// nobody can be asked. Any other call keeps the verdict of the directory the session started in.
async function unjudged(input, place, error) {
  if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return null;
  const [{ gitPolicy }, { canPrompt }, { evaluateCommand }] = await Promise.all([
    import('../src/lib/install-gate.mjs'),
    import('../src/lib/install-rules.mjs'),
    import('../src/lib/policy.mjs'),
  ]);
  if (gitPolicy() !== 'working-branches') return null;
  const command = input.tool_input?.command ?? '';
  let gitWrite = false;
  const gitRules = () => {
    gitWrite = true;
    return { decision: 'deny', reason: '' };
  };
  const options = { cwd: input.cwd || ROOT, dialect: 'bash', git: 'working-branches' };
  try {
    evaluateCommand(command, { ...options, gitRules, manifest: new Set() });
  } catch {
    gitWrite = GIT_WORD.test(command);
  }
  if (!gitWrite) return null;
  const asks = canPrompt(input.permission_mode);
  const rest = asks
    ? 'Approve it only if you would run it yourself.'
    : 'Nobody can be asked in this permission mode, so it is refused until the guard runs again.';
  const permissionDecisionReason = `session-guard could not judge this command for ${shortPath(place)} (${error}), so the git rules about the work of other sessions there were not applied. ${rest}`;
  const permissionDecision = asks ? 'ask' : 'deny';
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision,
      permissionDecisionReason,
    },
  };
}

// One answer from those of every place: a refusal wins over a question, notes are joined, and a
// turn is sent back when one place sends it back. `place` is null for the session's own directory.
export function merge(kind, event, parts) {
  const all = parts.flatMap(({ place, outputs }) => outputs.map((output) => ({ place, output })));
  if (!all.length) return null;
  if (all.length === 1 && all[0].place === null) return all[0].output;
  // The guard speaks of "this checkout" and of paths from its root: its lines name the clone,
  // unless every line names it already, as the notes of the queue do.
  const named = (place, text) => {
    if (!place || kind !== 'guard') return text;
    const told = `(${shortPath(place)})`;
    const lines = String(text).split('\n');
    return lines.every((line) => line.includes(told)) ? text : `In ${shortPath(place)}: ${text}`;
  };
  let decision = null;
  let reasons = [];
  let hookEventName = event;
  const contexts = [];
  const messages = [];
  const blocks = [];
  for (const { place, output } of all) {
    if (!output || typeof output !== 'object') continue;
    const specific = output.hookSpecificOutput ?? {};
    hookEventName = specific.hookEventName ?? hookEventName;
    const verdict = specific.permissionDecision;
    if (RANK[verdict] > (RANK[decision] ?? 0)) {
      decision = verdict;
      reasons = [];
    }
    if (verdict && verdict === decision)
      reasons.push({ place, text: specific.permissionDecisionReason ?? '' });
    if (specific.additionalContext) contexts.push(named(place, specific.additionalContext));
    if (output.systemMessage) messages.push(named(place, output.systemMessage));
    if (output.decision === 'block') blocks.push(output.reason ?? '');
  }
  // A reason that the directory the session started in gives as well is said once, unnamed.
  const here = new Set(reasons.filter(({ place }) => place === null).map(({ text }) => text));
  const said = reasons
    .filter(({ place, text }) => text && (place === null || !here.has(text)))
    .map(({ place, text }) => named(place, text));
  const merged = {};
  if (messages.length) merged.systemMessage = [...new Set(messages)].join('\n');
  if (blocks.length) Object.assign(merged, { decision: 'block', reason: blocks.join('\n') });
  const specific = {};
  if (decision)
    Object.assign(specific, {
      permissionDecision: decision,
      permissionDecisionReason: [...new Set(said)].join('\n'),
    });
  if (contexts.length) specific.additionalContext = [...new Set(contexts)].join('\n');
  if (Object.keys(specific).length) merged.hookSpecificOutput = { hookEventName, ...specific };
  return Object.keys(merged).length ? merged : null;
}

const print = (value) =>
  value !== null && process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));

// Handles the event here and for `places`, and prints one answer. `main` is this thread's handler
// (`run`, and `tidy` after a stopped wait): it runs exactly once, and its own error is thrown on.
export async function dispatch(kind, input, main, options = {}) {
  const { places, visits = [], env = process.env, start = thread, out = print } = options;
  const event = input.hook_event_name;
  const budgetMs = options.budgetMs ?? (kind === 'guard' ? GUARD_MS : 0);
  const guests = [];
  try {
    for (const place of places) guests.push(guest(kind, input, place, { budgetMs, start, env }));
    // `visits`: clones the call does not work in, where this process holds a ticket of the queue.
    const visit = { budgetMs: VISIT_MS, start, env, visit: true };
    for (const place of visits) guests.push(guest(kind, input, place, visit));
  } catch (error) {
    await Promise.all(guests.map((run) => run.end()));
    process.stderr.write(`ckit: the ${NAMES[kind]} looks after this directory only: ${error}\n`);
    return main.run(input);
  }
  const racing = kind === 'queue' && event === 'PreToolUse';
  const [mine, ...theirs] = await gather([own(input, main), ...guests], racing);
  if (mine.thrown) throw mine.thrown;
  const parts = [{ place: null, outputs: mine.outputs ?? [] }];
  try {
    for (const [at, answer] of theirs.entries()) {
      const visited = at >= places.length;
      const place = visited ? visits[at - places.length] : places[at];
      if (!answer.error) {
        // A visit has nothing to say to the call.
        if (!visited) parts.push({ place, outputs: answer.outputs ?? [] });
        continue;
      }
      process.stderr.write(
        `ckit: the ${NAMES[kind]} gave no answer for ${place}: ${answer.error}\n`,
      );
      const asked =
        kind === 'guard' && !visited ? await unjudged(input, place, answer.error) : null;
      if (asked) parts.push({ place: null, outputs: [asked] });
    }
    return out(merge(kind, event, parts));
  } catch {
    // What this directory answered is never lost to a fault in putting the answers together.
    return out(merge(kind, event, parts.slice(0, 1)));
  }
}
