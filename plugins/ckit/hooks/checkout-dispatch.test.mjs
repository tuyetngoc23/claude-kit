// Run: node --test hooks/checkout-dispatch.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { Worker } from 'node:worker_threads';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-dispatch-')));
const root = path.join(base, 'repo');
const clone = path.join(base, 'clone');
const other = path.join(base, 'other');
for (const dir of [root, clone, other]) fs.mkdirSync(dir, { recursive: true });

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
process.env.CLAUDE_KIT_CONFIG = '';
const { dispatch, merge } = await import('./checkout-dispatch.mjs');
const { emit, pause } = await import('./hook-output.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

// A worker that does what the `plan` of the event says for its root: answer, fail, stay
// silent, or wait until it is told to stop.
const WORKER = path.join(base, 'worker.mjs');
fs.writeFileSync(
  WORKER,
  `import { parentPort, workerData } from 'node:worker_threads';
const root = process.env.CLAUDE_KIT_ROOT;
const todo = workerData.input.plan?.[root] ?? { outputs: [] };
if (todo.fail) throw new Error('the handler broke');
if (todo.wait)
  parentPort.on('message', (message) => {
    if (message !== 'halt') return;
    parentPort.postMessage({ halted: true });
    parentPort.close();
  });
else if (!todo.silent) {
  const seen = { kind: workerData.kind, root, from: process.env.CLAUDE_KIT_AWAY_FROM };
  parentPort.postMessage({ outputs: todo.echo ? [seen] : todo.outputs });
  parentPort.close();
} else setInterval(() => null, 1000);
`,
);
const start = (options) => new Worker(WORKER, options);

const tell = (name, fields) => ({ hookSpecificOutput: { hookEventName: name, ...fields } });
const verdict = (decision, reason) =>
  tell('PreToolUse', { permissionDecision: decision, permissionDecisionReason: reason });
const note = (text, name = 'PostToolUse') => tell(name, { additionalContext: text });
const pre = (plan, command = 'make') => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  permission_mode: 'acceptEdits',
  cwd: root,
  plan,
});
// What the hook would print, and what was asked of the handler of this thread.
const run = async (kind, input, mine = [], options = {}) => {
  const printed = [];
  const calls = { run: 0, tidy: 0 };
  const main = {
    run: async () => {
      calls.run++;
      for (const output of mine) emit(output);
    },
    tidy: async () => {
      calls.tidy++;
    },
    ...options.main,
  };
  const out = (value) => printed.push(value);
  await dispatch(kind, input, main, { places: [clone], start, out, ...options, main: undefined });
  return { printed, calls };
};

describe('merge', () => {
  const here = (...outputs) => ({ place: null, outputs });
  const there = (...outputs) => ({ place: clone, outputs });

  test('nothing to say, and an answer of this directory alone, stay as they are', () => {
    assert.equal(merge('guard', 'PreToolUse', [here(), there()]), null);
    const only = verdict('ask', 'why');
    assert.equal(merge('guard', 'PreToolUse', [here(only), there()]), only);
    assert.equal(merge('queue', 'Stop', [here('plain text')]), 'plain text');
  });

  test('a refusal wins over a question, and only its reasons are given', () => {
    const merged = merge('guard', 'PreToolUse', [
      here(verdict('ask', 'asked here')),
      there(verdict('deny', 'refused there')),
    ]);
    assert.deepEqual(merged, verdict('deny', `In ${clone}: refused there`));
    const asked = merge('guard', 'PreToolUse', [here(), there(verdict('ask', 'asked there'))]);
    assert.deepEqual(asked, verdict('ask', `In ${clone}: asked there`));
  });

  test('a reason both places give is said once, and a second one names the clone', () => {
    const parts = [
      here(verdict('ask', 'not asked for in this turn')),
      there(verdict('ask', 'not asked for in this turn')),
      { place: other, outputs: [verdict('ask', 'takes in the work of another session')] },
    ];
    assert.deepEqual(
      merge('guard', 'PreToolUse', parts),
      verdict(
        'ask',
        `not asked for in this turn\nIn ${other}: takes in the work of another session`,
      ),
    );
  });

  test('the texts of a queue name their place themselves', () => {
    const waits = verdict('deny', `session queue (${clone}): not yet.`);
    assert.deepEqual(merge('queue', 'PreToolUse', [here(), there(waits)]), waits);
  });

  test('notes are joined, a note that comes with a verdict as well', () => {
    const merged = merge('guard', 'PostToolUse', [
      here(note('recorded here')),
      there(note('recorded there'), note('recorded there')),
    ]);
    assert.deepEqual(merged, note(`recorded here\nIn ${clone}: recorded there`));
    // A note of the queue names the clone on every line: it is not told where once more.
    const told = `session queue (${clone}): changed a.ts\nsession queue (${clone}): read it again`;
    assert.deepEqual(merge('guard', 'PostToolUse', [here(), there(note(told))]), note(told));
    const mixed = `${told}\nsession-guard: a.ts had changes`;
    const partly = merge('guard', 'PostToolUse', [here(), there(note(mixed))]);
    assert.deepEqual(partly, note(`In ${clone}: ${mixed}`));
    const both = merge('queue', 'PreToolUse', [
      here(note('works beside fix-a', 'PreToolUse')),
      there(verdict('deny', 'not yet')),
    ]);
    assert.deepEqual(
      both,
      tell('PreToolUse', {
        permissionDecision: 'deny',
        permissionDecisionReason: 'not yet',
        additionalContext: 'works beside fix-a',
      }),
    );
  });

  test('a turn is sent back when one place sends it back, and the user hears every place', () => {
    const merged = merge('queue', 'Stop', [
      here({ systemMessage: 'one file is left here' }),
      there({ decision: 'block', reason: 'a call waits there' }),
      { place: other, outputs: [{ systemMessage: 'two files are left there' }] },
    ]);
    assert.deepEqual(merged, {
      systemMessage: 'one file is left here\ntwo files are left there',
      decision: 'block',
      reason: 'a call waits there',
    });
  });
});

describe('dispatch', () => {
  test('the clone is asked in a thread whose root is the clone', async () => {
    const { printed, calls } = await run('guard', pre({ [clone]: { echo: true } }));
    assert.deepEqual(printed, [null]);
    assert.deepEqual(calls, { run: 1, tidy: 0 });
    const seen = [];
    const spy = (options) => {
      seen.push([
        options.env.CLAUDE_KIT_ROOT,
        options.env.CLAUDE_KIT_AWAY_FROM,
        options.workerData,
      ]);
      return start(options);
    };
    await run('queue', pre({}), [], { start: spy, places: [clone, other] });
    assert.deepEqual(
      seen.map(([to, from, data]) => [to, from, data.kind, data.input.tool_name]),
      [
        [clone, root, 'queue', 'Bash'],
        [other, root, 'queue', 'Bash'],
      ],
    );
  });

  test('a clone that is only visited hears of the call and has no say in the answer', async () => {
    const seen = [];
    const spy = (options) => {
      seen.push([options.env.CLAUDE_KIT_ROOT, options.workerData.visit]);
      return start(options);
    };
    const plan = {
      [clone]: { outputs: [verdict('ask', 'asked there')] },
      [other]: { outputs: [verdict('deny', 'never heard')] },
    };
    const both = { start: spy, places: [clone], visits: [other] };
    const { printed } = await run('queue', pre(plan), [], both);
    assert.deepEqual(seen, [
      [clone, false],
      [other, true],
    ]);
    assert.deepEqual(printed, [verdict('ask', 'asked there')]);
    // A visit that fails is no reason to ask the user about the call.
    const failing = { [other]: { fail: true } };
    const only = { places: [], visits: [other] };
    const line = `git -C ${other} add -A`;
    assert.deepEqual((await run('guard', pre(failing, line), [], only)).printed, [null]);
  });

  test('the answers of this directory and of the clone become one', async () => {
    const plan = { [clone]: { outputs: [verdict('ask', 'asked there')] } };
    const { printed } = await run('guard', pre(plan), [verdict('ask', 'asked here')]);
    assert.deepEqual(printed, [verdict('ask', `asked here\nIn ${clone}: asked there`)]);
    const quiet = await run('guard', pre({}), [verdict('deny', 'refused here')]);
    assert.deepEqual(quiet.printed, [verdict('deny', 'refused here')]);
  });

  test('a guard that fails for the clone leaves a git write to the user, and nothing else', async () => {
    const plan = { [clone]: { fail: true } };
    const line = `cd ${clone} && git commit -m x`;
    const [asked] = (await run('guard', pre(plan, line))).printed;
    assert.equal(asked.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(
      asked.hookSpecificOutput.permissionDecisionReason,
      /^session-guard could not judge this command for .*clone \(the handler broke\)/,
    );
    const headless = { ...pre(plan, line), permission_mode: 'dontAsk' };
    const [refused] = (await run('guard', headless)).printed;
    assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual((await run('guard', pre(plan, `cd ${clone} && make`))).printed, [null]);
    const kept = await run('guard', pre(plan, `cd ${clone} && make`), [verdict('ask', 'here')]);
    assert.deepEqual(kept.printed, [verdict('ask', 'here')]);
    const post = { ...pre(plan, line), hook_event_name: 'PostToolUse' };
    assert.deepEqual((await run('guard', post, [note('recorded')])).printed, [note('recorded')]);
  });

  test('a guard that does not answer in time counts as one that failed', async () => {
    const plan = { [clone]: { silent: true } };
    const line = `git -C ${clone} add -A`;
    const began = Date.now();
    const [asked] = (await run('guard', pre(plan, line), [], { budgetMs: 150 })).printed;
    assert.match(asked.hookSpecificOutput.permissionDecisionReason, /no answer within 0\.15 s/);
    assert.ok(Date.now() - began < 3000);
  });

  test('a queue that fails for the clone holds the call back nowhere', async () => {
    const plan = { [clone]: { fail: true } };
    assert.deepEqual((await run('queue', pre(plan, `cd ${clone} && make`))).printed, [null]);
  });

  test('a queue that answers "not yet" here stops the wait in the clone', async () => {
    const plan = { [clone]: { wait: true } };
    const began = Date.now();
    const { printed, calls } = await run('queue', pre(plan), [verdict('deny', 'not yet')]);
    assert.deepEqual(printed, [verdict('deny', 'not yet')]);
    assert.deepEqual(calls, { run: 1, tidy: 0 });
    assert.ok(Date.now() - began < 1500);
  });

  test('a queue that answers "not yet" in the clone stops the wait here and tidies it', async () => {
    const waits = verdict('deny', 'session queue: not yet');
    const plan = { [clone]: { outputs: [waits] } };
    let reached = false;
    const main = {
      run: async () => {
        await pause(60_000);
        reached = true;
      },
    };
    const began = Date.now();
    const { printed, calls } = await run('queue', pre(plan), [], { main });
    assert.deepEqual(printed, [waits]);
    assert.equal(calls.tidy, 1);
    assert.equal(reached, false);
    assert.ok(Date.now() - began < 1500);
  });

  test('an error of the handler of this directory is thrown on, and the thread is ended', async () => {
    const main = {
      run: async () => {
        throw new Error('the guard broke');
      },
    };
    const plan = { [clone]: { wait: true } };
    await assert.rejects(run('queue', pre(plan), [], { main }), /the guard broke/);
  });

  test('without a thread the handler of this directory answers alone, once', async () => {
    const failing = () => {
      throw new Error('no threads');
    };
    const { printed, calls } = await run('guard', pre({}), [], { start: failing });
    assert.deepEqual(printed, []);
    assert.equal(calls.run, 1);
  });
});
