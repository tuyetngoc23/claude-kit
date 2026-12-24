// Run: node --test src/lib/transcript.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  agentsOf,
  contextAtEnd,
  effortAtEnd,
  headOf,
  lastPromptId,
  listTranscripts,
  modelCallsOf,
  planStart,
  promptTrail,
  readEvents,
} from './transcript.mjs';
import {
  answered,
  aside,
  clearHead,
  derivedFrom,
  filler,
  interrupted,
  modelCall,
  notified,
  planHead,
  planPrompt,
  queued,
  toolResult,
  typed,
  user,
} from './transcript-fixture.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-transcript-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const project = path.join(base, 'projects', '-w-app');
const file = path.join(project, 'aaaaaaaa-1111.jsonl');
const at = (seconds) => new Date(Date.UTC(2026, 0, 5, 10, 0, seconds)).toISOString();
const ms = (seconds) => Date.parse(at(seconds));
const write = (target, records) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const lines = records.map((record) =>
    typeof record === 'string' ? record : JSON.stringify(record),
  );
  fs.writeFileSync(target, `${lines.join('\n')}\n`);
};
const said = (seconds, content, extra = {}) => ({
  type: 'assistant',
  isSidechain: false,
  cwd: '/w/app',
  version: '2.1.332',
  timestamp: at(seconds),
  requestRef: 'r1',
  effort: 'max',
  message: { id: 'msg1', model: 'claude-test-1', content },
  ...extra,
});
const bash = { command: 'grep -n x a.txt\nsecond line', description: 'Find x' };

write(file, [
  '{"type":"api-request-blob","body":"never parsed: {{{',
  { type: 'mode', mode: 'normal' },
  { type: 'permission-mode', permissionMode: 'plan' },
  { type: 'api-request', id: 'r1', timestamp: at(1), querySource: 'repl_main_thread' },
  said(4, [{ type: 'thinking', thinking: 'secret thoughts' }], { thinkingDurationMs: 2500 }),
  said(5, [{ type: 'tool_use', id: 'c1', name: 'Bash', input: bash }]),
  said(5, [{ type: 'thinking', thinking: 'untimed' }]),
  {
    type: 'user',
    timestamp: at(6),
    message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'file contents' }] },
    permissionDecision: { decision: 'accept', source: 'user_temporary' },
  },
  { type: 'user', timestamp: at(7), origin: { kind: 'human' }, message: { content: 'next' } },
  { type: 'user', timestamp: at(8), origin: { kind: 'task-notification' }, message: {} },
  { type: 'user', timestamp: at(0), isCompactSummary: true, message: { content: 'summary' } },
  { type: 'user', timestamp: at(9), isMeta: true, message: { content: 'reminder' } },
  said(10, [{ type: 'text', text: 'API Error' }], {
    isApiErrorMessage: true,
    apiErrorStatus: 529,
    requestRef: undefined,
    message: { id: 'e1', model: '<synthetic>', content: [] },
  }),
  {
    type: 'system',
    subtype: 'compact_boundary',
    timestamp: at(11),
    compactMetadata: { trigger: 'auto', durationMs: 1500 },
  },
  {
    type: 'system',
    subtype: 'stop_hook_summary',
    timestamp: at(12),
    hookInfos: [{ command: 'node hooks/a.mjs', durationMs: 40 }],
  },
  { type: 'system', subtype: 'local_command', timestamp: at(13) },
  { type: 'system', subtype: 'away_summary', timestamp: at(13) },
  {
    type: 'attachment',
    timestamp: at(14),
    attachment: { type: 'hook_success', command: 'node hooks/b.mjs', durationMs: 60 },
  },
  {
    type: 'attachment',
    timestamp: at(15),
    attachment: { type: 'queued_command', commandMode: 'task-notification' },
  },
  {
    type: 'attachment',
    timestamp: at(15),
    attachment: { type: 'queued_command', commandMode: 'prompt' },
  },
  {
    type: 'cost-state',
    totalAPIDuration: 9000,
    totalToolDuration: 1000,
    totalDuration: 20000,
    totalCostUSD: 1.5,
  },
  { type: 'assistant', message: { id: 'no-time' } },
  'not json at all',
]);

describe('readEvents', () => {
  const events = readEvents(file);

  test('keeps one event per record it reads, in the order of the file', () => {
    assert.deepEqual(
      events.map((event) => event.type),
      [
        'mode',
        'request',
        'assistant',
        'assistant',
        'assistant',
        'result',
        'prompt',
        'prompt',
        'assistant',
        'compact',
        'hooks',
        'prompt',
        'hooks',
        'notice',
        'cost',
      ],
    );
  });

  test('reduces a record to the fields the report reads', () => {
    const [mode, request, thought, called, untimed, result, typed, notified, failed] = events;
    assert.deepEqual(mode, { type: 'mode', mode: 'plan' });
    assert.deepEqual(request, {
      type: 'request',
      at: ms(1),
      id: 'r1',
      source: 'repl_main_thread',
    });
    assert.deepEqual(thought, {
      type: 'assistant',
      at: ms(4),
      side: false,
      id: 'msg1',
      ref: 'r1',
      model: 'claude-test-1',
      effort: 'max',
      version: '2.1.332',
      thinkingMs: 2500,
      error: null,
      usage: null,
      calls: [],
    });
    assert.deepEqual(called.calls, [
      { id: 'c1', name: 'Bash', command: 'grep -n x a.txt\nsecond line', hint: 'Find x' },
    ]);
    assert.deepEqual([called.thinkingMs, untimed.thinkingMs], [0, null]);
    assert.deepEqual(result, {
      type: 'result',
      at: ms(6),
      side: false,
      ids: ['c1'],
      by: 'user_temporary',
    });
    assert.deepEqual([typed.from, notified.from], ['human', 'task-notification']);
    assert.deepEqual([failed.error, failed.model, failed.ref], ['529', '<synthetic>', null]);
  });

  test('hooks, compaction, slash commands and the totals of Claude Code', () => {
    const [compact, stop, command, hook, notice, cost] = events.slice(9);
    assert.deepEqual(compact, { type: 'compact', at: ms(11), ms: 1500, trigger: 'auto' });
    assert.deepEqual(stop.runs, [{ command: 'node hooks/a.mjs', ms: 40 }]);
    assert.deepEqual(command, { type: 'prompt', at: ms(13), side: false, from: 'human' });
    assert.deepEqual(hook.runs, [{ command: 'node hooks/b.mjs', ms: 60 }]);
    assert.deepEqual(notice, { type: 'notice', at: ms(15) });
    assert.deepEqual(cost, {
      type: 'cost',
      apiMs: 9000,
      toolMs: 1000,
      wallMs: 20000,
      usd: 1.5,
      models: [],
    });
  });

  test('the totals of Claude Code name the tokens and the cost of each model', () => {
    const totals = path.join(base, 'elsewhere', 'totals.jsonl');
    const own = {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 3000,
      cacheCreationInputTokens: 500,
      cacheCreationEphemeral1hInputTokens: 400,
      costUSD: 0.25,
    };
    const modelUsage = { 'claude-test-1': own, 'claude-test-2': {}, broken: null };
    write(totals, [{ type: 'cost-state', totalCostUSD: 0.25, modelUsage }]);
    assert.deepEqual(readEvents(totals)[0].models, [
      {
        model: 'claude-test-1',
        usd: 0.25,
        usage: { input: 100, output: 20, cacheRead: 3000, cacheWrite: 500, cacheWriteHour: 400 },
      },
      {
        model: 'claude-test-2',
        usd: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteHour: 0 },
      },
    ]);
  });

  test('what the model thought and what a tool returned is not kept', () => {
    assert.doesNotMatch(JSON.stringify(events), /secret thoughts|file contents|summary|reminder/);
  });

  test('a long hint keeps the start of a command and the end of a path', () => {
    const deep = path.join(base, 'elsewhere', 'deep.jsonl');
    const target = `/w/${'folder/'.repeat(30)}a.ts`;
    const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
    write(deep, [
      said(1, [
        tool('c1', 'Edit', { file_path: target }),
        tool('c2', 'Bash', { command: `cat ${target}\nls` }),
        tool('c3', 'Read', { file_path: '/w/app/b.ts' }),
      ]),
    ]);
    const [edit, shell, short] = readEvents(deep)[0].calls.map((call) => call.hint);
    assert.deepEqual([edit.length, path.basename(edit)], [120, 'a.ts']);
    assert.deepEqual([shell.length, shell.slice(0, 13)], [120, 'cat /w/folder']);
    assert.equal(short, '/w/app/b.ts');
  });

  test('an answer carries its token counts, and an approved plan is an event', () => {
    const counted = path.join(base, 'elsewhere', 'counted.jsonl');
    const usage = {
      input_tokens: 3,
      output_tokens: 40,
      cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 700,
      cache_creation: { ephemeral_1h_input_tokens: 600, ephemeral_5m_input_tokens: 100 },
    };
    const answer = (id, counts) => said(1, [], { message: { id, usage: counts, content: [] } });
    write(counted, [
      answer('m1', usage),
      answer('m2', { output_tokens: 7 }),
      { type: 'attachment', timestamp: at(3), attachment: { type: 'plan_mode_exit' } },
    ]);
    const [full, bare, approved] = readEvents(counted);
    assert.deepEqual(full.usage, {
      input: 3,
      output: 40,
      cacheRead: 5000,
      cacheWrite: 700,
      cacheWriteHour: 600,
    });
    assert.deepEqual(bare.usage, {
      input: 0,
      output: 7,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWriteHour: 0,
    });
    assert.deepEqual(approved, { type: 'approved', at: ms(3) });
  });

  test('without results the records of the user are passed over unparsed', () => {
    const lines = path.join(base, 'elsewhere', 'lines.jsonl');
    const stamp = `"timestamp":"${at(1)}"`;
    const quoted = '{"id":"m7","model":"claude-test-1","content":[],"type":"user"}';
    write(lines, [
      // As Claude Code writes them: the type of a user record comes before its message.
      `{"parentUuid":"p1","isSidechain":false,"promptId":"x","type":"user",${stamp},"message":{"content":"go"}}`,
      `{"parentUuid":null,"isSidechain":false,"type":"user",${stamp},"message":{"content":[{"type":"tool_result","tool_use_id":"c1"}]}}`,
      { type: 'user', timestamp: at(1), message: { content: 'next' } },
      // An answer is read even when what it holds looks like the start of a user record.
      `{"parentUuid":"p2","isSidechain":false,"message":${quoted},"type":"assistant",${stamp}}`,
      { type: 'system', subtype: 'local_command', timestamp: at(2) },
    ]);
    const types = (options) => readEvents(lines, options).map((event) => event.type);
    assert.deepEqual(types(), ['prompt', 'result', 'prompt', 'assistant', 'prompt']);
    assert.deepEqual(types({ results: false }), ['assistant', 'prompt']);
  });
});

describe('where transcripts are', () => {
  test('every transcript of a config directory, and none for a missing one', () => {
    fs.writeFileSync(path.join(project, 'notes.txt'), 'not a transcript\n');
    fs.mkdirSync(path.join(project, 'folder.jsonl'));
    const found = listTranscripts(base);
    assert.deepEqual(
      found.map((entry) => [entry.id, entry.file]),
      [['aaaaaaaa-1111', file]],
    );
    assert.equal(typeof found[0].mtimeMs, 'number');
    assert.deepEqual(listTranscripts(path.join(base, 'missing')), []);
  });

  test('subagents are the transcripts in the folder of the session', () => {
    const dir = path.join(project, 'aaaaaaaa-1111', 'subagents');
    write(path.join(dir, 'agent-x1.jsonl'), [{ type: 'mode' }]);
    write(path.join(dir, 'agent-x2.jsonl'), [{ type: 'mode' }]);
    fs.writeFileSync(path.join(dir, 'agent-x1.meta.json'), '{"agentType":"Explore"}');
    assert.deepEqual(agentsOf(file), [
      { file: path.join(dir, 'agent-x1.jsonl'), meta: { agentType: 'Explore' } },
      { file: path.join(dir, 'agent-x2.jsonl'), meta: {} },
    ]);
    assert.deepEqual(agentsOf(path.join(project, 'none.jsonl')), []);
  });

  test('a request Claude Code made on its own is kept beside the agents, with its answer', () => {
    const kept = path.join(project, 'aaaaaaaa-1111', 'subagents', 'model-calls');
    const counted = {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 4,
      cache_creation: { ephemeral_1h_input_tokens: 4 },
    };
    const usage = { input: 10, output: 20, cacheRead: 300, cacheWrite: 4, cacheWriteHour: 4 };
    const [sentA, promptA, cameA] = modelCall('a', at(1), answered('req_a', counted));
    const agent = { model: 'claude-haiku-5-5', output_config: { effort: 'high' } };
    const [sentB, promptB, cameB] = modelCall('b', at(2), answered('req_b', counted), agent);
    // An answer that never came has no token counts.
    const failed = modelCall('c', at(3), { requestId: 'req_c', isAnswered: false, status: 529 });
    const [, , lost] = modelCall('d', at(4), answered('req_d', counted));
    // The second request was sent before the first one was answered.
    const first = [sentA, promptA, sentB, promptB, cameA, cameB];
    const rest = [...failed, { ...lost, parentUuid: 'not-kept' }, 'not json at all'];
    write(path.join(kept, 'calls.jsonl.record'), [...first, ...rest]);
    const main = { source: 'compact', model: 'claude-opus-5-6', effort: 'max', usage };
    assert.deepEqual(modelCallsOf(file), [
      { id: 'req_a', at: ms(1), ...main },
      { id: 'req_b', at: ms(2), ...main, model: 'claude-haiku-5-5', effort: 'high' },
      // What an answer was asked with is unknown when the request is not in the file.
      { id: 'req_d', at: ms(4), ...main, model: null, effort: null },
    ]);
    assert.deepEqual(modelCallsOf(path.join(project, 'none.jsonl')), []);
    // The folder holds no transcript of an agent.
    assert.equal(agentsOf(file).length, 2);
  });
});

describe('headOf', () => {
  test('where the session ran and when it began', () => {
    assert.deepEqual(headOf(file), { cwd: '/w/app', startedAt: ms(1) });
  });

  test('a directory with spaces and accents, behind a long first prompt', () => {
    const long = path.join(project, 'long.jsonl');
    const prompt = { content: 'x'.repeat(40 * 1024) };
    write(long, [{ type: 'user', message: prompt, timestamp: at(2), cwd: '/w/dự án "a"' }]);
    assert.deepEqual(headOf(long), { cwd: '/w/dự án "a"', startedAt: ms(2) });
  });

  test('a file that names neither, or that is missing', () => {
    const bare = path.join(project, 'bare.jsonl');
    write(bare, [{ type: 'mode', mode: 'normal' }]);
    assert.deepEqual(headOf(bare), { cwd: null, startedAt: null });
    assert.deepEqual(headOf(path.join(project, 'gone.jsonl')), { cwd: null, startedAt: null });
  });
});

describe('effortAtEnd', () => {
  const session = path.join(base, 'effort', 'session.jsonl');
  const answer = (seconds, effort, extra = {}) => said(seconds, [], { effort, ...extra });
  const typed = (text, extra = {}) => ({
    type: 'user',
    timestamp: at(30),
    message: { content: `<local-command-stdout>${text}</local-command-stdout>` },
    ...extra,
  });
  const level = (records) => {
    write(session, records);
    return effortAtEnd(session);
  };

  test('the latest answer of the main thread that names a level decides', () => {
    assert.equal(level([answer(1, 'low'), answer(2, 'max')]), 'max');
    assert.equal(
      level([
        answer(1, 'low'),
        answer(2, 'high', { isSidechain: true }),
        answer(3, 'high', { isApiErrorMessage: true }),
        // What a resume leaves behind: an answer of no model, at no level.
        answer(4, undefined, { message: { model: '<synthetic>', content: [] } }),
        { type: 'last-prompt', leafUuid: 'u1' },
        '{"type":"api-request-blob","body":"never parsed: \\"effort\\":\\"high\\" {{{',
        'not json at all',
      ]),
      'low',
    );
  });

  test('an /effort typed after the last answer wins, in both wordings', () => {
    const set = 'Set effort level to max (this session only): Maximum capability';
    assert.equal(level([answer(1, 'high'), typed(set)]), 'max');
    assert.equal(level([answer(1, 'high'), typed('Effort level set to auto')]), 'auto');
    assert.equal(level([typed(set), answer(1, 'high')]), 'high');
  });

  test('the same words anywhere else do not count', () => {
    const words = '<local-command-stdout>Set effort level to low';
    for (const record of [
      typed('Set effort level to low', { isCompactSummary: true }),
      typed('Set effort level to low', { isMeta: true }),
      typed('Set effort level to low', { isSidechain: true }),
      typed('Current effort level: low (Quick answers)'),
      { type: 'user', message: { content: `why does it say ${words}?` } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: words }] } },
      { type: 'system', subtype: 'local_command', content: words },
      { type: 'attachment', message: { content: words } },
    ])
      assert.equal(level([answer(1, 'high'), record]), 'high', JSON.stringify(record));
  });

  test('an answer behind a large record is found, but not one further back than 4 MB', () => {
    const filler = (bytes) => ({ type: 'attachment', attachment: { content: 'x'.repeat(bytes) } });
    assert.equal(level([answer(1, 'xhigh'), filler(300 * 1024)]), 'xhigh');
    assert.equal(level([answer(1, 'xhigh'), filler(5 * 1024 * 1024)]), null);
  });

  test('null when nothing names a level, and for a file that is empty or missing', () => {
    assert.equal(level([answer(1, undefined), { type: 'mode', mode: 'normal' }]), null);
    assert.equal(level([]), null);
    assert.equal(effortAtEnd(path.join(base, 'effort', 'gone.jsonl')), null);
    assert.equal(effortAtEnd(undefined), null);
  });
});

describe('contextAtEnd', () => {
  const session = path.join(base, 'context', 'session.jsonl');
  const answer = (model, usage, extra = {}) =>
    said(1, [], { message: { id: 'm', model, usage, content: [] }, ...extra });
  const reads = {
    input_tokens: 5,
    cache_creation_input_tokens: 1000,
    cache_read_input_tokens: 200000,
    output_tokens: 900,
  };
  const end = (records) => {
    write(session, records);
    return contextAtEnd(session);
  };

  test('what the latest answer of the main thread read, and the model that gave it', () => {
    const earlier = answer('claude-a', { input_tokens: 9 });
    assert.deepEqual(end([earlier, answer('claude-b', reads)]), {
      tokens: 201005,
      model: 'claude-b',
    });
    assert.deepEqual(end([answer('claude-a', { input_tokens: 9 })]), {
      tokens: 9,
      model: 'claude-a',
    });
  });

  test('an agent, an error row, a resume and bookkeeping lines are passed over', () => {
    assert.deepEqual(
      end([
        answer('claude-b', reads),
        answer('claude-c', { input_tokens: 1 }, { isSidechain: true }),
        answer('claude-c', { input_tokens: 1 }, { isApiErrorMessage: true }),
        answer('<synthetic>', { input_tokens: 0 }),
        said(2, []),
        { type: 'user', message: { content: 'next' } },
        { type: 'last-prompt', leafUuid: 'u1' },
        '{"type":"api-request-blob","body":"never parsed: \\"usage\\" {{{',
        'not json at all',
      ]),
      { tokens: 201005, model: 'claude-b' },
    );
  });

  test('null without an answer, and for a file that is empty or missing', () => {
    assert.equal(end([{ type: 'mode', mode: 'normal' }]), null);
    assert.equal(end([]), null);
    assert.equal(contextAtEnd(path.join(base, 'context', 'gone.jsonl')), null);
    assert.equal(contextAtEnd(undefined), null);
  });
});

describe('promptTrail', () => {
  const session = path.join(base, 'trail', 'session.jsonl');
  const trail = (records, id, options) => {
    write(session, records);
    return promptTrail(session, id, options);
  };
  const kinds = (rows) => rows.map((row) => `${row.kind}:${row.id}`);

  test('the records of the user in the order of the file, a prompt with who wrote it', () => {
    const rows = trail(
      [
        typed('p1', 'fix the footer'),
        said(1, [{ type: 'tool_use', id: 'c1', name: 'Bash', input: bash }]),
        toolResult('p1'),
        // A result can carry the new id before the prompt that brought it.
        toolResult('p2'),
        queued('p2', 'commit when done'),
        toolResult('p2'),
      ],
      'p2',
    );
    assert.deepEqual(rows, [
      { id: 'p1', kind: 'prompt', by: 'human', queued: false, text: 'fix the footer' },
      { id: 'p1', kind: 'result' },
      { id: 'p2', kind: 'result' },
      { id: 'p2', kind: 'prompt', by: 'human', queued: true, text: 'commit when done' },
      { id: 'p2', kind: 'result' },
    ]);
  });

  test('null when only tool results carry the id, or a later prompt has another one', () => {
    assert.equal(trail([typed('p1', 'go'), toolResult('p2')], 'p2'), null);
    assert.equal(trail([typed('p1', 'go'), queued('p2', 'more'), notified('p3')], 'p2'), null);
    assert.equal(trail([typed('p1', 'go'), planPrompt()], 'p1'), null);
    assert.deepEqual(kinds(trail([typed('p1', 'go'), typed('p1', 'again')], 'p1')), [
      'prompt:p1',
      'prompt:p1',
    ]);
  });

  test('a person wrote a prompt with the origin "human", or a headless one without origin', () => {
    const image = [
      { type: 'text', text: 'look at this' },
      { type: 'image', source: {} },
      { type: 'text', text: 'then commit' },
    ];
    const rows = trail(
      [
        notified('p1'),
        notified('p2', 'peer'),
        planPrompt(),
        user('p3', 'run it', { promptSource: 'sdk' }),
        user('p4', 'take it', { origin: { kind: 'human' } }),
        user('p5', 'who knows', { promptSource: 'elsewhere' }),
        typed('p6', image, 'suggestion_accepted'),
      ],
      'p6',
    );
    assert.deepEqual(
      rows.map((row) => [row.id, row.by, row.queued]),
      [
        ['p1', 'program', false],
        ['p2', 'program', false],
        [null, 'program', false],
        ['p3', 'human', false],
        ['p4', 'human', false],
        ['p5', 'program', false],
        ['p6', 'human', false],
      ],
    );
    assert.equal(rows.at(-1).text, 'look at this\nthen commit');
  });

  test('an interrupt is told apart; a summary, a reminder and an agent are not prompts', () => {
    const rows = trail(
      [
        typed('p1', 'go'),
        interrupted('p1'),
        user('p1', 'This session is being continued', { isCompactSummary: true }),
        aside('p1'),
        user('p1', [{ type: 'text', text: 'a reminder' }], { isMeta: true }),
        { ...typed('p9', 'an agent was told'), isSidechain: true },
        { type: 'user', promptId: 'p9', message: { content: 'not as Claude Code writes it' } },
        // What the result of a shell command names further in is not the origin of a prompt.
        { ...toolResult('p1'), serverClassifierContext: { visibility: { origin: { host: 'x' } } } },
        'not json at all',
      ],
      'p1',
    );
    assert.deepEqual(kinds(rows), [
      'prompt:p1',
      'interrupt:p1',
      'other:p1',
      'other:p1',
      'other:p1',
      'result:p1',
    ]);
  });

  test('a prompt further back than the first piece is found only by a deep reading', () => {
    const records = [typed('p1', 'commit this'), filler(300 * 1024), toolResult('p1')];
    assert.deepEqual(kinds(trail(records, 'p1')), ['prompt:p1', 'result:p1']);
    assert.equal(trail(records, 'p1', { deep: false }), null);
    assert.equal(trail([typed('p1', 'commit this'), filler(33 * 1024 * 1024)], 'p1'), null);
  });

  test('a message typed into a running turn brings the records of that turn along', () => {
    const records = [toolResult('p1'), filler(300 * 1024), queued('p2', 'and the header')];
    assert.deepEqual(kinds(trail(records, 'p2')), ['result:p1', 'prompt:p2']);
    assert.deepEqual(kinds(trail(records, 'p2', { deep: false })), ['prompt:p2']);
    // Any other prompt says by itself what its turn is asked for.
    const alone = [toolResult('p1'), filler(300 * 1024), typed('p2', 'commit')];
    assert.deepEqual(kinds(trail(alone, 'p2')), ['prompt:p2']);
  });

  test('undefined for a file that is empty or missing', () => {
    assert.equal(trail([], 'p1'), null);
    fs.writeFileSync(session, '');
    assert.equal(promptTrail(session, 'p1'), undefined);
    assert.equal(promptTrail(path.join(base, 'trail', 'gone.jsonl'), 'p1'), undefined);
    assert.equal(promptTrail(undefined, 'p1'), undefined);
  });
});

describe('planStart', () => {
  const session = path.join(base, 'plan', 'session.jsonl');
  const start = (records) => {
    write(session, records);
    return planStart(session);
  };
  const OLD = 'bbbbbbbb-2222';

  test('a session that an approved plan opened names the session it follows', () => {
    assert.deepEqual(start(planHead(OLD)), { from: OLD });
    // Behind the output of the start hooks, as in a real session, and before its own history.
    const history = derivedFrom([OLD, 'clear'], ['cccccccc-3333', 'clear'], [OLD, 'compact']);
    assert.deepEqual(start([history, filler(20 * 1024), planPrompt(), typed('p1', 'next')]), {
      from: OLD,
    });
  });

  test('null for any other beginning', () => {
    assert.equal(start(clearHead(OLD)), null);
    assert.equal(start([typed('p1', 'hello')]), null);
    assert.equal(start([planPrompt()]), null);
    assert.equal(start([derivedFrom([OLD, 'clear']), { ...planPrompt(), promptId: 'p1' }]), null);
    assert.equal(start([derivedFrom([OLD, 'clear']), typed(null, 'Implement the plan')]), null);
    assert.equal(start([derivedFrom([OLD, 'resume'], ['x', 'clear']), planPrompt()]), null);
    assert.equal(start([derivedFrom([OLD, 'clear']), filler(300 * 1024), planPrompt()]), null);
  });

  test('undefined while the first prompt is not written, or only in part', () => {
    assert.equal(start([{ type: 'mode', mode: 'normal' }, derivedFrom([OLD, 'clear'])]), undefined);
    const lines = planHead(OLD).map((record) => JSON.stringify(record));
    fs.writeFileSync(session, `${lines.slice(0, 2).join('\n')}\n${lines[2].slice(0, 90)}`);
    assert.equal(planStart(session), undefined);
    assert.equal(planStart(path.join(base, 'plan', 'gone.jsonl')), undefined);
  });
});

describe('lastPromptId', () => {
  const session = path.join(base, 'last', 'session.jsonl');
  const last = (records) => {
    write(session, records);
    return lastPromptId(session);
  };

  test('the prompt id on the latest record of the user, null when it has none', () => {
    const agent = { ...toolResult('p9'), isSidechain: true };
    assert.equal(last([typed('p1', 'plan it'), toolResult('p1'), interrupted('p1')]), 'p1');
    assert.equal(last([typed('p1', 'go'), toolResult('p2'), said(1, []), agent]), 'p2');
    assert.equal(last([typed('p1', 'go'), planPrompt(), toolResult(null)]), null);
  });

  test('undefined when the file holds no record of the user, or is missing', () => {
    assert.equal(last([{ type: 'mode', mode: 'normal' }]), undefined);
    assert.equal(lastPromptId(path.join(base, 'last', 'gone.jsonl')), undefined);
  });
});
