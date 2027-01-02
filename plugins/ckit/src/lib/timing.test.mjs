// Run: node --test src/lib/timing.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  agentRows,
  agentRun,
  analyze,
  isLookup,
  partition,
  readsOnly,
  STALLED_MS,
  summarize,
} from './timing.mjs';

const s = (seconds) => seconds * 1000;
const sent = (id, at) => ({ type: 'request', at: s(at), id, source: 'main' });
const said = (id, at, extra = {}) => ({
  type: 'assistant',
  at: s(at),
  side: false,
  id,
  ref: id.replace('m', 'r'),
  model: 'model-a',
  effort: 'max',
  version: '2.1.0',
  thinkingMs: 0,
  error: null,
  calls: [],
  ...extra,
});
const call = (id, name, command = null) => ({ id, name, command, hint: command ?? name });
const got = (id, at, by = 'config') => ({ type: 'result', at: s(at), side: false, ids: [id], by });
const typed = (at, from = 'human') => ({ type: 'prompt', at: s(at), side: false, from });
const mode = (name) => ({ type: 'mode', mode: name });

// One session of 470 seconds with every kind of wait in it.
const SESSION = [
  typed(0),
  mode('plan'),
  sent('r1', 1),
  said('m1', 4, { thinkingMs: 2000 }),
  said('m1', 5, { calls: [call('c1', 'Bash', 'grep -n x a.txt')] }),
  said('m1', 6, { calls: [call('c2', 'Read')] }),
  got('c1', 5.5),
  got('c2', 8),
  sent('r2', 9),
  { ...said('e1', 10), ref: null, model: '<synthetic>', error: '529' },
  sent('r3', 11),
  said('m3', 14, { calls: [call('c3', 'ExitPlanMode')] }),
  got('c3', 44, 'user_temporary'),
  mode('auto'),
  sent('r4', 45),
  said('m4', 47, { calls: [call('c4', 'Bash', 'npm test')] }),
  got('c4', 57, 'user_temporary'),
  sent('r5', 58),
  said('m5', 60, { calls: [call('c5', 'Agent')] }),
  got('c5', 60.5),
  sent('r6', 61),
  said('m6', 63),
  { type: 'notice', at: s(163) },
  sent('r7', 164),
  said('m7', 166),
  typed(466),
  sent('r8', 467),
  said('m8', 470),
];

describe('readsOnly', () => {
  const lookups = [
    'grep -rn foo src | head -5',
    'cd /w/app && git log --oneline -5',
    'git -C /w/app status --short',
    "sed -n '1,20p' a.txt",
    "sed 's/a/b/' a.txt | head -3",
    "gsed -n '1,20p' a.txt | gwc -l",
    "find . -name '*.ts' -exec grep -l foo {} +",
    "find . -name '*.ts' | xargs -n 1 wc -l",
    'cat a.txt 2>/dev/null; echo ---; wc -l < b.txt',
    'for f in a b; do cat "$f"; done',
    'if [ -f a.txt ]; then cat a.txt; fi',
    'LC_ALL=C sort names.txt',
    'ls > /dev/null 2>&1',
    'timeout 5 grep -r foo .',
    'echo "$(cat a.txt)"',
    'ckit reuse --all',
    'ckit cache --all',
    'S=/w/app',
  ];
  const others = [
    'sed -i s/a/b/ a.txt',
    "sed -I '' s/a/b/ a.txt",
    'gsed -i s/a/b/ a.txt',
    'echo hi > out.txt',
    'grep foo a.txt >> log.txt',
    "find . -name '*.tmp' -delete",
    'find . -type f | xargs rm',
    'find . -type f -exec rm {} ;',
    "cat <<'EOF' > notes.txt\nx\nEOF",
    'grep foo a.txt | sh',
    'echo "$(rm a.txt)"',
    'git commit -m x',
    'git push',
    'ckit guard run --label tests',
    'node script.mjs',
    'npm test',
    "'unterminated",
    '',
  ];

  test('commands that only read are lookups', () => {
    for (const command of lookups) assert.equal(readsOnly(command), true, command);
  });

  test('a command that writes, runs a program or cannot be parsed is not', () => {
    for (const command of others) assert.equal(readsOnly(command), false, command);
  });

  test('a call is a lookup by its tool, or for Bash by its command', () => {
    assert.equal(isLookup({ name: 'Read' }), true);
    assert.equal(isLookup({ name: 'Grep' }), true);
    assert.equal(isLookup({ name: 'Edit' }), false);
    assert.equal(isLookup({ name: 'Bash', command: 'ls -la' }), true);
    assert.equal(isLookup({ name: 'Bash', command: 'rm a.txt' }), false);
    assert.equal(isLookup({ name: 'PowerShell', command: 'Get-Content a.txt' }), null);
  });

  test('a caller can name more readers, and redirect targets that are not its files', () => {
    const also = (program, args) => program === 'git' && args[0] === 'fetch';
    assert.equal(readsOnly('git fetch origin'), false);
    assert.equal(readsOnly('git fetch origin', { also }), true);
    assert.equal(readsOnly('git pull', { also }), false);
    assert.equal(readsOnly('cd /w/app && git fetch | tail -2', { also }), true);
    assert.equal(readsOnly("find . -name '*.git' -exec git fetch {} +", { also }), true);
    const outside = (target) => target.text.startsWith('/elsewhere/');
    assert.equal(readsOnly('grep foo a.txt > /elsewhere/out.txt', { outside }), true);
    assert.equal(readsOnly('grep foo a.txt > out.txt', { outside }), false);
    assert.equal(readsOnly('rm a.txt > /elsewhere/out.txt', { outside }), false);
  });
});

describe('analyze', () => {
  const session = analyze(SESSION);

  test('every moment of the session is counted once', () => {
    assert.deepEqual(session.wall, {
      total: s(470),
      model: s(19),
      unanswered: s(1),
      tools: s(2),
      agents: s(0.5),
      questions: s(30),
      permission: s(10),
      stalled: 0,
      away: s(300),
      background: s(100),
      other: s(7.5),
    });
    const { total, ...parts } = session.wall;
    assert.equal(
      Object.values(parts).reduce((sum, ms) => sum + ms, 0),
      total,
    );
  });

  test('a request runs from when it was sent to its last block', () => {
    assert.deepEqual(
      session.requests.map((request) => request.ms),
      [5, 3, 2, 2, 2, 2, 3].map(s),
    );
    const [first, second, third] = session.requests;
    assert.deepEqual(
      [first.mode, second.mode, third.mode, first.thinkingMs, first.calls, first.estimated],
      ['plan', 'plan', 'auto', 2000, 2, false],
    );
    assert.deepEqual(first.next, { name: 'Bash', hint: 'grep -n x a.txt' });
    assert.deepEqual(
      session.requests.map((request) => request.lookup),
      [true, false, false, false, null, null, null],
    );
  });

  test('a call counts the wait it added after the answer was complete', () => {
    assert.deepEqual(
      session.calls.map(({ name, ms, kind }) => [name, ms, kind]),
      [
        ['Bash', 0, 'tools'],
        ['Read', s(2), 'tools'],
        ['ExitPlanMode', s(30), 'questions'],
        ['Bash', s(10), 'permission'],
        ['Agent', s(0.5), 'agents'],
      ],
    );
  });

  test('requests without an answer and API errors are told apart from the model', () => {
    assert.deepEqual([session.unanswered, session.errors, session.open], [1, ['529'], 0]);
    assert.equal(session.version, '2.1.0');
  });

  test('a request longer than the limit is a stall, not model time', () => {
    const stalled = analyze([typed(0), sent('r1', 1), said('m1', 1000)]);
    assert.equal(stalled.requests[0].stalled, true);
    assert.deepEqual([stalled.wall.model, stalled.wall.stalled, stalled.stalled], [0, s(999), 1]);
    assert.ok(s(999) > STALLED_MS);
    assert.equal(summarize([stalled]).model.requests, 0);
  });

  test('a call sits behind the prompt of another call: that wait is not its own', () => {
    const edits = ['c1', 'c2', 'c3'].map((id) => call(id, 'Edit'));
    const batch = analyze([
      typed(0),
      sent('r1', 1),
      said('m1', 2, { calls: edits }),
      got('c1', 30, 'user_temporary'),
      got('c2', 28),
      got('c3', 33),
    ]);
    assert.deepEqual(
      batch.calls.map(({ ms, kind }) => [ms, kind]),
      [
        [s(28), 'permission'],
        [0, 'tools'],
        [s(3), 'tools'],
      ],
    );
    assert.deepEqual([batch.wall.permission, batch.wall.tools], [s(28), s(3)]);
  });

  test('a result that comes hours later is a stall, not the time of the tool', () => {
    const late = analyze([
      typed(0),
      sent('r1', 1),
      said('m1', 2, { calls: [call('c1', 'Write'), call('c2', 'Agent')] }),
      got('c1', 5000),
      got('c2', 4000),
    ]);
    assert.deepEqual(
      late.calls.map(({ name, kind }) => [name, kind]),
      [
        ['Write', 'stalled'],
        ['Agent', 'agents'],
      ],
    );
    assert.deepEqual([late.wall.agents, late.wall.stalled, late.stalled], [s(3998), s(1000), 1]);
    assert.deepEqual(summarize([late]).tools, [
      { name: 'Agent', calls: 1, ms: s(3998) },
      { name: 'Write', calls: 1, ms: 0 },
    ]);
  });

  test('without request records the start is the step before', () => {
    const answer = { ...said('m1', 3), ref: null };
    const old = analyze([typed(0), answer]);
    assert.deepEqual([old.requests[0].ms, old.requests[0].estimated], [s(3), true]);
    const late = analyze([typed(5), answer, said('m2', 9)]);
    assert.equal(late.requests[0].ms, 0);
  });

  test('a call without a result is open, and records of the other chain are left out', () => {
    const open = analyze([
      typed(0),
      sent('r1', 1),
      said('m1', 2, { calls: [call('c1', 'Bash', 'ls')] }),
      { ...said('m9', 50), side: true },
    ]);
    assert.deepEqual([open.open, open.calls.length, open.requests.length], [1, 0, 1]);
    assert.equal(open.wall.total, s(2));
  });

  test('a transcript without activity gives zeros', () => {
    const empty = analyze([mode('plan')]);
    assert.deepEqual([empty.wall.total, empty.requests.length], [0, 0]);
  });
});

describe('partition', () => {
  test('where intervals overlap the model comes first, then tools', () => {
    const wall = partition(
      [
        { from: 0, to: 10, kind: 'tools' },
        { from: 2, to: 4, kind: 'model' },
        { from: 3, to: 12, kind: 'questions' },
      ],
      [],
      0,
      20,
    );
    assert.deepEqual([wall.model, wall.tools, wall.questions, wall.other], [2, 8, 2, 8]);
  });

  test('a gap is the wait of whatever ended it', () => {
    const waits = [
      { at: 6, kind: 'background' },
      { at: 9, kind: 'away' },
    ];
    const wall = partition([{ from: 0, to: 1, kind: 'model' }], waits, 0, 10);
    assert.deepEqual([wall.background, wall.away, wall.other], [5, 3, 1]);
  });
});

describe('summarize', () => {
  const summary = summarize([{ id: 'one', ...analyze(SESSION) }]);

  test('the model line: count, median, p90, longest and the share that was thinking', () => {
    assert.deepEqual(summary.model, {
      requests: 7,
      ms: s(19),
      medianMs: s(2),
      p90Ms: s(3.8),
      longestMs: s(5),
      thinkingMs: 2000,
      thinkingOfMs: s(19),
      thinkingKnown: 7,
      estimated: 0,
    });
    assert.deepEqual(summary.plan, { requests: 2, ms: s(8) });
    assert.deepEqual(summary.efforts, [
      { model: 'model-a', effort: 'max', requests: 7, ms: s(19) },
    ]);
  });

  test('how the requests use tools', () => {
    assert.deepEqual(summary.toolUse, {
      requests: 4,
      single: 3,
      classified: 4,
      lookups: 1,
      lookupMs: s(5),
    });
    assert.deepEqual(summary.tools, [
      { name: 'Read', calls: 1, ms: s(2) },
      { name: 'Agent', calls: 1, ms: s(0.5) },
      { name: 'Bash', calls: 2, ms: 0 },
      { name: 'ExitPlanMode', calls: 1, ms: 0 },
    ]);
  });

  test('the slowest steps name what came next and their session', () => {
    assert.equal(summary.slowest.length, 5);
    assert.deepEqual(summary.slowest[0], {
      kind: 'model',
      ms: s(5),
      thinkingMs: 2000,
      next: { name: 'Bash', hint: 'grep -n x a.txt' },
      session: 'one',
    });
    assert.deepEqual([summary.unanswered, summary.errors, summary.cost], [1, { 529: 1 }, null]);
  });

  test('several sessions add up, and a missing duration of thinking is said', () => {
    const costly = { type: 'cost', apiMs: 9000, toolMs: 1000, wallMs: 20000, usd: 1.5 };
    const unknown = analyze([typed(0), sent('r1', 1), said('m1', 3, { thinkingMs: null })]);
    const both = summarize([analyze([...SESSION, costly]), unknown]);
    assert.deepEqual(
      [both.sessions, both.wall.total, both.model.requests, both.model.thinkingKnown],
      [2, s(473), 8, 7],
    );
    assert.deepEqual(both.cost, {
      sessions: 1,
      apiMs: 9000,
      toolMs: 1000,
      wallMs: 20000,
      usd: 1.5,
    });
    assert.deepEqual([both.start, both.end], [0, s(470)]);
  });

  test('hooks and compaction are totalled from what was recorded', () => {
    const extra = [
      {
        type: 'hooks',
        at: s(2),
        runs: [{ command: 'node hooks/a.mjs', ms: 40 }, { command: 'x' }],
      },
      { type: 'hooks', at: s(3), runs: [{ command: 'node hooks/b.mjs', ms: 90 }] },
      { type: 'compact', at: s(4), ms: 1500, trigger: 'auto' },
      { type: 'compact', at: s(5), ms: null, trigger: 'manual' },
    ];
    const { hooks, compaction } = summarize([analyze([...SESSION, ...extra])]);
    assert.deepEqual(hooks, {
      runs: 2,
      ms: 130,
      slowest: { command: 'node hooks/b.mjs', ms: 90 },
    });
    assert.deepEqual(compaction, { count: 2, ms: 1500 });
  });
});

describe('agents', () => {
  const events = [
    { ...typed(0), side: true },
    sent('r1', 1),
    { ...said('m1', 9), side: true, effort: 'high', model: 'model-b' },
  ];

  test('one run is read from its own transcript and the note beside it', () => {
    const run = agentRun({ agentType: 'Explore', model: 'alias' }, analyze(events, { side: true }));
    assert.deepEqual(run, {
      type: 'Explore',
      model: 'model-b',
      effort: 'high',
      ms: s(9),
      requests: 1,
    });
    assert.deepEqual(agentRun({}, analyze([], { side: true })), {
      type: 'agent',
      model: null,
      effort: null,
      ms: 0,
      requests: 0,
    });
  });

  test('runs are grouped by kind, model and effort, the longest first', () => {
    const run = (type, ms) => ({ type, model: 'model-b', effort: 'high', ms, requests: 2 });
    assert.deepEqual(agentRows([run('Explore', 10), run('Plan', 50), run('Explore', 30)]), [
      { type: 'Plan', model: 'model-b', effort: 'high', runs: 1, ms: 50, requests: 2 },
      { type: 'Explore', model: 'model-b', effort: 'high', runs: 2, ms: 40, requests: 4 },
    ]);
  });
});
