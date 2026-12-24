// Run: node --test src/lib/usage.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { callsOf, costOf, dayOf, ownCallsOf, priceOf, summarize } from './usage.mjs';

// Local time, like the days of the report.
const at = (day, seconds = 0) => new Date(2026, 0, day, 10, 0, seconds).getTime();
const midnight = (day) => new Date(2026, 0, day).getTime();
const counts = (input, output, cacheRead = 0, cacheWrite = 0, cacheWriteHour = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cacheWriteHour,
});
const answer = (id, when, usage, extra = {}) => ({
  type: 'assistant',
  at: when,
  side: false,
  id,
  model: 'claude-opus-5-5',
  effort: 'max',
  error: null,
  usage,
  ...extra,
});
const agent = (id, when, usage, extra = {}) =>
  answer(id, when, usage, { side: true, model: 'claude-haiku-5-5', effort: 'high', ...extra });
// Millionths of a dollar: sums of prices are not exact in floating point.
const micro = (value) => Math.round(value * 1e6);
const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-5-5';

describe('list prices', () => {
  test('a model is priced by its own name, with or without the date of a snapshot', () => {
    assert.deepEqual(priceOf('claude-opus-5-5'), [4, 20, 0.2, 5, 8]);
    assert.deepEqual(priceOf('claude-opus-5-5-20261001'), [4, 20, 0.2, 5, 8]);
    assert.deepEqual(priceOf('claude-opus-5-6'), [4, 20, 0.2, 5, 8]);
    assert.deepEqual(priceOf('claude-sonnet-5-6'), [2, 10, 0.1, 2.5, 4]);
    assert.deepEqual(priceOf('claude-opus-5'), [5, 25, 0.5, 6.25, 10]);
    assert.deepEqual(priceOf('claude-opus-4-5-20251101'), [5, 25, 0.5, 6.25, 10]);
    assert.deepEqual(priceOf('claude-opus-4-20250514'), [15, 75, 1.5, 18.75, 30]);
    assert.deepEqual(priceOf('claude-fable-5-2'), priceOf('claude-mythos-5-2'));
    assert.deepEqual(priceOf(HAIKU), [0.1, 0.5, 0.01, 0.125, 0.2]);
    // A version without a row is not priced as the one its name begins with.
    const unknown = ['claude-opus-5-7', 'claude-opus-5-6-fast', 'claude-test-1', 'opus', ''];
    for (const name of [...unknown, null, undefined])
      assert.equal(priceOf(name), null, String(name));
  });

  test('a long prompt costs more where the list says so, each request on its own', () => {
    assert.deepEqual(priceOf(HAIKU, 100000), [0.1, 0.5, 0.01, 0.125, 0.2]);
    assert.deepEqual(priceOf(HAIKU, 100001), [0.5, 2.5, 0.05, 0.625, 1]);
    assert.deepEqual(priceOf(OPUS, 900000), [4, 20, 0.2, 5, 8]);
    // What a request took from the cache and added to it is part of its prompt.
    assert.equal(micro(costOf(counts(40000, 1000, 50000, 10000), HAIKU)), 6250);
    assert.equal(micro(costOf(counts(40002, 1000, 50000, 10000), HAIKU)), 31251);
    // A sum of many requests is priced by the length the caller names.
    assert.equal(micro(costOf(counts(1e6, 0), HAIKU)), 500000);
    assert.equal(micro(costOf(counts(1e6, 0), HAIKU, 0)), 100000);
  });

  test('each kind of token has its price, and a cache write kept for an hour costs more', () => {
    const million = 1e6;
    const cost = (usage) => micro(costOf(usage, OPUS));
    assert.equal(cost(counts(million, 0)), 4e6);
    assert.equal(cost(counts(0, million)), 20e6);
    assert.equal(cost(counts(0, 0, million)), 0.2e6);
    assert.equal(cost(counts(0, 0, 0, million)), 5e6);
    assert.equal(cost(counts(0, 0, 0, million, million)), 8e6);
    assert.equal(cost(counts(0, 0, 0, million, 400000)), 6.2e6);
    // A record that keeps more for an hour than it wrote at all is priced within what it wrote.
    assert.equal(cost(counts(0, 0, 0, million, 2 * million)), 8e6);
    assert.equal(costOf(counts(million, million), 'claude-test-1'), null);
  });

  test('a day is a day of the local clock', () => {
    assert.equal(dayOf(new Date(2026, 0, 5, 23, 59, 59).getTime()), '2026-01-05');
    assert.equal(dayOf(new Date(2026, 11, 3).getTime()), '2026-12-03');
  });
});

describe('callsOf', () => {
  const totals = (usd) => ({
    type: 'cost',
    usd,
    models: [{ model: OPUS, usd, usage: counts(usd, usd) }],
  });
  const events = [
    { type: 'mode', mode: 'plan' },
    answer('m1', at(5, 1), counts(1000, 2000, 100000)),
    answer('m1', at(5, 2), counts(1000, 2000, 100000)),
    answer('m2', at(5, 3), counts(0, 1000, 200000)),
    { type: 'approved', at: at(5, 4) },
    { type: 'mode', mode: 'auto' },
    answer('m3', at(5, 5), counts(0, 1000, 200000)),
    agent('s1', at(5, 6), counts(10, 10), { effort: undefined }),
    { type: 'compact', at: at(5, 7), ms: 900, trigger: 'auto' },
    answer('e1', at(5, 8), counts(9, 9), { error: '529' }),
    answer('r1', at(5, 8), counts(0, 0), { model: '<synthetic>' }),
    answer('n1', at(5, 8), null),
    { type: 'prompt', at: at(5, 9), side: false, from: 'human' },
    totals(1),
    totals(2),
  ];

  test('an answer written as several records is one request, with what it read and cost', () => {
    const { calls } = callsOf(events);
    assert.deepEqual(
      calls.map((call) => [call.at, call.mode, call.side, call.context, micro(call.usd)]),
      [
        [at(5, 1), 'plan', false, 101000, 64000],
        [at(5, 3), 'plan', false, 200000, 60000],
        [at(5, 5), 'auto', false, 200000, 60000],
        [at(5, 6), null, true, 10, 6],
      ],
    );
    const [first, , , side] = calls;
    assert.deepEqual([first.model, first.effort, first.output], [OPUS, 'max', 2000]);
    assert.deepEqual([side.model, side.effort], ['claude-haiku-5-5', null]);
  });

  test('an approved plan and a compaction are marked by the requests before them', () => {
    const { marks, recorded } = callsOf(events);
    assert.deepEqual(marks, [
      { type: 'approved', at: at(5, 4), before: 2 },
      { type: 'compact', at: at(5, 7), before: 4 },
    ]);
    assert.deepEqual(recorded, [{ model: OPUS, usd: 2, usage: counts(2, 2) }]);
    assert.deepEqual(callsOf([]), { calls: [], marks: [], recorded: null, continued: false });
  });

  test('an answer that a later file repeats is counted in the first', () => {
    const seen = new Set();
    assert.equal(callsOf(events, seen).continued, false);
    const [, repeated, , , , , , ofAgent] = events;
    const later = callsOf([repeated, ofAgent, answer('m9', at(6, 1), counts(1, 1))], seen);
    assert.deepEqual(
      later.calls.map((call) => call.at),
      [at(6, 1)],
    );
    assert.equal(later.continued, true);
    // The answer of an agent alone does not make a session the continuation of another.
    assert.equal(callsOf([ofAgent], seen).continued, false);
  });
});

// A request Claude Code made on its own, as `modelCallsOf` reads it.
const kept = (id, when, usage, extra = {}) => ({
  id,
  at: when,
  source: 'compact',
  model: OPUS,
  effort: 'max',
  usage,
  ...extra,
});

describe('ownCallsOf', () => {
  test('a request Claude Code made on its own is a request beside the conversation', () => {
    const seen = new Set();
    const records = [
      kept('req_1', at(5, 6), counts(15000, 14000, 290000), { model: 'claude-opus-5-6' }),
      kept('req_2', at(5, 9), counts(1, 1), { model: null, effort: null }),
    ];
    const brief = (call) => [call.at, call.source, call.side, call.mode, call.model, call.effort];
    const calls = ownCallsOf(records, seen);
    assert.deepEqual(calls.map(brief), [
      [at(5, 6), 'compact', true, null, 'claude-opus-5-6', 'max'],
      [at(5, 9), 'compact', true, null, null, null],
    ]);
    const [first, unknown] = calls;
    assert.deepEqual([first.context, first.output, micro(first.usd)], [305000, 14000, 398000]);
    assert.equal(unknown.usd, null);
    // A session that continues another may keep the same request again.
    assert.deepEqual(ownCallsOf(records, seen), []);
    assert.deepEqual(ownCallsOf([]), []);
  });
});

describe('summarize', () => {
  const own = [
    { model: OPUS, usd: 0.5, usage: counts(100000, 5000) },
    { model: 'claude-test-1', usd: 9, usage: counts(1, 1) },
  ];
  const first = {
    id: 'aaaaaaaa-1',
    project: '/w/app',
    ...callsOf([
      { type: 'mode', mode: 'plan' },
      answer('a1', at(5, 1), counts(1000, 2000, 100000)),
      answer('a2', at(5, 2), counts(0, 1000, 200000)),
      { type: 'approved', at: at(5, 3) },
      { type: 'mode', mode: 'auto' },
      answer('a3', at(5, 4), counts(0, 1000, 200000)),
      answer('a4', at(5, 5), counts(0, 500, 300000), { effort: 'xhigh' }),
      { type: 'compact', at: at(5, 6) },
      { type: 'mode', mode: 'plan' },
      answer('a5', at(5, 7), counts(0, 0, 100000)),
      { type: 'cost', models: own },
    ]),
    agents: [
      {
        type: 'Explore',
        calls: callsOf([
          agent('s1', at(5, 4), counts(10000, 2000)),
          agent('s2', at(5, 5), counts(10000, 2000)),
        ]).calls,
      },
    ],
  };
  const unpriced = answer('b1', at(6, 1), counts(5, 5, 990), {
    model: 'claude-test-1',
    effort: null,
  });
  const second = { id: 'bbbbbbbb-2', project: '/w/other', agents: [], ...callsOf([unpriced]) };
  const later = answer('c1', at(9, 1), counts(0, 0, 1000));
  const third = { id: 'cccccccc-3', project: '/w/app', agents: [], ...callsOf([later]) };
  const range = { since: midnight(5), until: midnight(8) };
  const summary = summarize([first, second, third], range);
  const brief = (rows) => rows.map((row) => [row.key, row.requests, row.tokens, micro(row.usd)]);

  test('the total of the range, and the sessions that have a request in it', () => {
    assert.deepEqual(
      [summary.sessions, summary.since, summary.until],
      [2, range.since, range.until],
    );
    assert.deepEqual(
      { ...summary.total, usd: micro(summary.total.usd) },
      {
        requests: 8,
        tokens: 930500,
        usd: 278000,
        input: 21005,
        output: 8505,
        cacheRead: 900990,
        cacheWrite: 0,
      },
    );
    assert.deepEqual(summary.unpriced, { requests: 1, models: ['claude-test-1'] });
  });

  test('by day in order, by model, effort and mode from the costliest down', () => {
    assert.deepEqual(brief(summary.days), [
      ['2026-01-05', 7, 929500, 278000],
      ['2026-01-06', 1, 1000, 0],
    ]);
    assert.deepEqual(brief(summary.models), [
      [OPUS, 5, 905500, 274000],
      ['claude-haiku-5-5', 2, 24000, 4000],
      ['claude-test-1', 1, 1000, 0],
    ]);
    assert.deepEqual(brief(summary.efforts), [
      ['max', 4, 605000, 204000],
      ['xhigh', 1, 300500, 70000],
      ['high', 2, 24000, 4000],
      [null, 1, 1000, 0],
    ]);
    // The mode is the one of the main thread: the requests of agents are left out.
    assert.deepEqual(brief(summary.modes), [
      ['plan', 3, 404000, 144000],
      ['auto', 2, 501500, 130000],
      [null, 1, 1000, 0],
    ]);
  });

  test('agents by type, model and effort, with their runs', () => {
    const { rows, ...sums } = summary.agents;
    assert.deepEqual({ ...sums, usd: micro(sums.usd) }, { requests: 2, tokens: 24000, usd: 4000 });
    assert.deepEqual(
      rows.map((row) => ({ ...row, usd: micro(row.usd) })),
      [
        {
          type: 'Explore',
          model: 'claude-haiku-5-5',
          effort: 'high',
          runs: 1,
          requests: 2,
          tokens: 24000,
          usd: 4000,
        },
      ],
    );
  });

  test('what a request reads, and how an approved plan was built', () => {
    assert.deepEqual(summary.context, { mean: 150333, start: 995, compactions: 1 });
    // The build ends where the session plans again: the last request is not part of it.
    assert.deepEqual(summary.plans, { approved: 1, context: 200000, requests: 2, atMax: 1 });
  });

  test('projects, the costliest sessions, and the prices on the tokens Claude Code counted', () => {
    assert.deepEqual(brief(summary.projects), [
      ['/w/app', 7, 929500, 278000],
      ['/w/other', 1, 1000, 0],
    ]);
    assert.deepEqual(
      summary.top.map((session) => ({ ...session, usd: micro(session.usd) })),
      [
        {
          id: 'aaaaaaaa-1',
          project: '/w/app',
          usd: 278000,
          requests: 7,
          tokens: 929500,
          day: '2026-01-05',
        },
        {
          id: 'bbbbbbbb-2',
          project: '/w/other',
          usd: 0,
          requests: 1,
          tokens: 1000,
          day: '2026-01-06',
        },
      ],
    );
    // A model without a list price is left out on both sides.
    const { sessions, usd, counted } = summary.recorded;
    assert.deepEqual([sessions, micro(usd), micro(counted)], [1, 500000, 500000]);
  });

  test('a request Claude Code made on its own counts in every sum and is listed by its kind', () => {
    const compacted = counts(10000, 5000, 200000);
    const session = {
      id: 'gggggggg-7',
      project: '/w/app',
      agents: [],
      own: ownCallsOf([
        kept('r1', at(5, 2), compacted),
        kept('r2', at(5, 3), compacted),
        kept('r3', at(5, 4), counts(100, 100), { source: 'title', effort: null }),
        kept('r4', at(9, 1), compacted),
      ]),
      ...callsOf([answer('g1', at(5, 1), counts(0, 1000, 100000))]),
    };
    const { total, own, agents, modes, context, top } = summarize([session], range);
    assert.deepEqual(
      [total.requests, total.tokens, micro(total.usd)],
      [4, 531200, 40000 + 360000 + 2400],
    );
    const { rows, ...sums } = own;
    assert.deepEqual(
      { ...sums, usd: micro(sums.usd) },
      { requests: 3, tokens: 430200, usd: 362400 },
    );
    assert.deepEqual(
      rows.map((row) => ({ ...row, usd: micro(row.usd) })),
      [
        { source: 'compact', model: OPUS, effort: 'max', requests: 2, tokens: 430000, usd: 360000 },
        { source: 'title', model: OPUS, effort: null, requests: 1, tokens: 200, usd: 2400 },
      ],
    );
    // No agent made them, and they are no request of the main thread.
    assert.deepEqual([agents.requests, agents.rows], [0, []]);
    assert.deepEqual(brief(modes), [[null, 1, 101000, 40000]]);
    assert.deepEqual([context.mean, top[0].requests], [100000, 4]);
    // A session of a Claude Code that kept none has none.
    assert.deepEqual(summary.own, { requests: 0, tokens: 0, usd: 0, rows: [] });
  });

  test('the tokens Claude Code counted for a session are priced as short prompts', () => {
    const sums = [{ model: HAIKU, usd: 0.2, usage: counts(1e6, 0, 1e6) }];
    const session = {
      id: 'ffffffff-6',
      project: '/w/app',
      agents: [],
      ...callsOf([answer('f1', at(5, 1), counts(1, 1)), { type: 'cost', models: sums }]),
    };
    const { usd, counted } = summarize([session]).recorded;
    assert.deepEqual([micro(usd), micro(counted)], [200000, 110000]);
  });

  test('only what lies in the range counts', () => {
    const part = summarize([first, second], { since: at(5, 5), until: at(5, 6) });
    assert.deepEqual([part.sessions, part.total.requests, part.agents.requests], [1, 2, 1]);
    // The first request and the approval came before the range, the compaction at its end.
    assert.deepEqual(part.context, { mean: 300000, start: null, compactions: 0 });
    assert.deepEqual(part.plans, { approved: 0, context: null, requests: 0, atMax: 0 });
    const none = summarize([third], range);
    assert.deepEqual([none.sessions, none.total.requests, none.context.mean], [0, 0, null]);
    assert.deepEqual([none.days, none.top, none.recorded.sessions], [[], [], 0]);
    assert.equal(summarize([first, second, third]).total.requests, 9);
  });

  test('a build ends with the next approval, and a plan approved at once has no size', () => {
    const session = {
      id: 'dddddddd-4',
      project: '/w/app',
      agents: [],
      ...callsOf([
        { type: 'approved', at: at(5, 1) },
        answer('d1', at(5, 2), counts(0, 0, 70000)),
        { type: 'approved', at: at(5, 3) },
        answer('d2', at(5, 4), counts(0, 0, 80000), { effort: 'xhigh' }),
        answer('d3', at(5, 5), counts(0, 0, 90000), { effort: 'high' }),
      ]),
    };
    assert.deepEqual(summarize([session]).plans, {
      approved: 2,
      context: 70000,
      requests: 3,
      atMax: 1,
    });
  });

  test('answers of an agent kept in the transcript of the session are a run of their own', () => {
    const session = {
      id: 'eeeeeeee-5',
      project: '/w/app',
      agents: [],
      ...callsOf([
        answer('e1', at(5, 1), counts(0, 0, 40000)),
        agent('e2', at(5, 2), counts(100, 100)),
        agent('e3', at(5, 3), counts(100, 100)),
      ]),
    };
    const { agents, modes, context } = summarize([session]);
    assert.deepEqual(
      agents.rows.map((row) => [row.type, row.model, row.effort, row.runs, row.requests]),
      [['agent', 'claude-haiku-5-5', 'high', 1, 2]],
    );
    assert.deepEqual(brief(modes), [[null, 1, 40000, 8000]]);
    assert.deepEqual(context, { mean: 40000, start: 40000, compactions: 0 });
    // A session that continues another did not begin with its first request here.
    assert.equal(summarize([{ ...session, continued: true }]).context.start, null);
  });
});
