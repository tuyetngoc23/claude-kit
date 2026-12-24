// Run: node --test src/cli/usage.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { answered, modelCall, writeTranscript } from '../lib/transcript-fixture.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-usage-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const repo = path.join(base, 'repo');
const elsewhere = path.join(base, 'elsewhere');
const claude = path.join(base, 'claude');
fs.mkdirSync(repo);
fs.mkdirSync(elsewhere);
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// UTC makes the day of a request and the day a date option names the same on every machine.
const env = {
  ...process.env,
  TZ: 'UTC',
  CLAUDE_CONFIG_DIR: claude,
  CLAUDE_KIT_ROOT: repo,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '',
};
const usage = (...args) => {
  const run = spawnSync(process.execPath, [bin, 'usage', ...args], {
    cwd: repo,
    env,
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};

const FIRST = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECOND = 'bbbbbbbb-0000-4000-8000-000000000002';
const THIRD = 'cccccccc-0000-4000-8000-000000000003';
const FORK = 'dddddddd-0000-4000-8000-000000000004';

const at = (day, seconds) => new Date(Date.UTC(2026, 0, day, 10, 0, seconds)).toISOString();
const read = (input, output, cached) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cached,
});
const said = (id, day, seconds, counts, extra = {}) => ({
  type: 'assistant',
  isSidechain: false,
  timestamp: at(day, seconds),
  effort: 'max',
  ...extra,
  message: { id, model: extra.model ?? 'claude-opus-5-5', usage: counts, content: [] },
});
const began = (cwd, day) => ({
  type: 'user',
  cwd,
  timestamp: at(day, 0),
  message: { content: 'go' },
});
const planned = [
  said('m1', 5, 1, read(1000, 2000, 100000)),
  said('m1', 5, 2, read(1000, 2000, 100000)),
  said('m2', 5, 3, read(0, 1000, 200000)),
];
const own = { 'claude-opus-5-5': { inputTokens: 100000, outputTokens: 5000, costUSD: 0.5 } };

// The newest file is the one named last, whatever the order of writing.
let written = 0;
function save(project, id, lines) {
  const file = path.join(claude, 'projects', project, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  const stamp = new Date(Date.UTC(2026, 0, 20, 0, written++));
  fs.utimesSync(file, stamp, stamp);
  return file;
}

// A plan of two requests, approved, built in two more and compacted; one agent beside it.
const first = save('-w-app', FIRST, [
  began(repo, 5),
  { type: 'permission-mode', permissionMode: 'plan' },
  ...planned,
  { type: 'attachment', timestamp: at(5, 4), attachment: { type: 'plan_mode_exit' } },
  { type: 'permission-mode', permissionMode: 'auto' },
  said('m3', 5, 5, read(0, 1000, 200000)),
  said('m4', 5, 6, read(0, 500, 300000), { effort: 'xhigh' }),
  { type: 'system', subtype: 'compact_boundary', timestamp: at(5, 7), compactMetadata: {} },
  { type: 'cost-state', totalCostUSD: 0.5, modelUsage: own },
]);
const subagents = path.join(first.replace(/\.jsonl$/, ''), 'subagents');
fs.mkdirSync(subagents, { recursive: true });
const searched = said('s1', 5, 5, read(10000, 2000, 0), {
  isSidechain: true,
  effort: undefined,
  model: 'claude-haiku-5-5',
});
fs.writeFileSync(path.join(subagents, 'agent-x1.jsonl'), `${JSON.stringify(searched)}\n`);
fs.writeFileSync(
  path.join(subagents, 'agent-x1.meta.json'),
  JSON.stringify({ agentType: 'Explore', effort: 'high' }),
);
save('-w-elsewhere', SECOND, [
  began(elsewhere, 6),
  said('b1', 6, 1, read(5, 5, 990), { effort: undefined, model: 'claude-test-1' }),
]);
const third = save('-w-app', THIRD, [began(repo, 9), said('c1', 9, 1, read(0, 0, 1000))]);
// Claude Code compacted the third session once; a second try was never answered.
writeTranscript(
  path.join(third.replace(/\.jsonl$/, ''), 'subagents', 'model-calls', 'calls.jsonl.record'),
  [
    ...modelCall('k1', at(9, 2), answered('req_k1', read(15000, 14000, 290000))),
    ...modelCall('k2', at(9, 3), { requestId: 'req_k2', isAnswered: false, status: 529 }),
  ],
);
// A session that continues the first one repeats its answers before it adds its own.
save('-w-app', FORK, [began(repo, 5), ...planned, said('f1', 7, 1, read(0, 1000, 50000))]);

const THREE_DAYS = ['--since', '2026-01-05', '--until', '2026-01-08'];
const lines = (out) => out.trimEnd().split('\n');

describe('ckit usage', () => {
  test('the days asked for, every answer counted once', () => {
    const { code, out, err } = usage(...THREE_DAYS);
    assert.deepEqual([code, err], [0, '']);
    const [title, ...rows] = lines(out);
    assert.match(title, /^ckit usage: 2026-01-05 to 2026-01-07 · 3 sessions under .*claude$/);
    assert.deepEqual(rows.slice(0, 12), [
      'total        7 requests · 870K tokens · $0.286 at list prices',
      '             input 11K · output 8K · cache read 851K · cache write 0',
      'by day       2026-01-05 · 5 requests · 818K tokens · $0.256',
      '             2026-01-06 · 1 request · 1K tokens',
      '             2026-01-07 · 1 request · 51K tokens · $0.030',
      'by model     opus-5-5 · 71% of the requests · 99% of the cost · 857K tokens · $0.057 a request',
      '             haiku-5-5 · 14% of the requests · 1% of the cost · 12K tokens · $0.002 a request',
      '             test-1 · 14% of the requests · 0% of the cost · 1K tokens · no list price',
      'by effort    of the cost: max 75% · xhigh 24% · high 1% · not recorded 0%',
      'by mode      of the cost on the main thread: auto 46% · plan 44% · not recorded 11%',
      'agents       1% of the cost · 1 request in 1 run',
      '             Explore on haiku-5-5 at high ×1 · $0.002 a run',
    ]);
  });

  test('what a request reads, how the plan was built, and where the tokens went', () => {
    const rows = lines(usage(...THREE_DAYS).out).slice(13);
    assert.deepEqual(rows.slice(0, 2), [
      'context      a request of the main thread reads 142K tokens on average · the first request of a session 995 (median) · 1 compaction',
      'plans        1 approved · 200K tokens in the conversation when approved (median) · 50% of the 2 requests that built them at effort max',
    ]);
    assert.match(rows[2], /^by project {3}\S*repo 100% · \S*elsewhere 0%$/);
    assert.match(rows[3], /^top sessions aaaaaaaa · 2026-01-05 · \S*repo · 5 requests · \$0\.256$/);
    assert.match(rows[4], /^ {13}dddddddd · 2026-01-07 · \S*repo · 1 request · \$0\.030$/);
    assert.match(rows[5], /^ {13}bbbbbbbb · 2026-01-06 · \S*elsewhere · 1 request · \$0\.00$/);
    assert.deepEqual(rows.slice(6), [
      'claude code  priced the tokens it counted itself in 1 session at $0.500 · the list prices here give $0.500 for them',
      'note         1 request on a model without a list price, counted in tokens only: test-1',
    ]);
  });

  test('--days counts back from --until, and --here keeps to this directory', () => {
    assert.equal(usage('--days', '3', '--until', '2026-01-08').out, usage(...THREE_DAYS).out);
    const [day, total] = lines(usage('--days', '1', '--until', '2026-01-06').out);
    assert.match(day, /^ckit usage: 2026-01-05 · 1 session under /);
    assert.match(total, /^total {8}5 requests · 818K tokens · \$0\.256 at list prices$/);
    const [title, sum] = lines(usage('--here', ...THREE_DAYS).out);
    assert.match(title, /^ckit usage: 2026-01-05 to 2026-01-07 · 2 sessions under /);
    assert.match(sum, /^total {8}6 requests · 869K tokens · \$0\.286 at list prices$/);
  });

  test('without a list price the shares are of tokens', () => {
    const [title, ...rows] = lines(usage('--since', '2026-01-06', '--until', '2026-01-07').out);
    assert.match(title, /^ckit usage: 2026-01-06 · 1 session under /);
    assert.deepEqual(rows.slice(0, 7), [
      'total        1 request · 1K tokens',
      '             input 5 · output 5 · cache read 990 · cache write 0',
      'by day       2026-01-06 · 1 request · 1K tokens',
      'by model     test-1 · 100% of the requests · 100% of the tokens · 1K tokens · no list price',
      'by effort    of the tokens: not recorded 100%',
      'by mode      of the tokens on the main thread: not recorded 100%',
      'context      a request of the main thread reads 995 tokens on average · the first request of a session 995 (median) · 0 compactions',
    ]);
    assert.match(
      rows[8],
      /^top sessions bbbbbbbb · 2026-01-06 · \S*elsewhere · 1 request · 1K tokens$/,
    );
    assert.equal(rows.length, 10);
  });

  test('a request Claude Code made on its own is counted, and listed by what it was for', () => {
    const { code, out, err } = usage('--since', '2026-01-09', '--until', '2026-01-10');
    assert.deepEqual([code, err], [0, '']);
    const [title, ...rows] = lines(out);
    assert.match(title, /^ckit usage: 2026-01-09 · 1 session under /);
    assert.deepEqual(rows.slice(0, 10), [
      'total        2 requests · 320K tokens · $0.398 at list prices',
      '             input 15K · output 14K · cache read 291K · cache write 0',
      'by day       2026-01-09 · 2 requests · 320K tokens · $0.398',
      'by model     opus-5-6 · 50% of the requests · 100% of the cost · 319K tokens · $0.398 a request',
      '             opus-5-5 · 50% of the requests · 0% of the cost · 1K tokens · $0.000 a request',
      'by effort    of the cost: max 100%',
      'by mode      of the cost on the main thread: not recorded 100%',
      'own requests 100% of the cost · 1 request',
      '             compact on opus-5-6 at max ×1 · $0.398 a request',
      'context      a request of the main thread reads 1K tokens on average · the first request of a session 1K (median) · 0 compactions',
    ]);
    const { own, total } = JSON.parse(usage('--json', '--since', '2026-01-09').out);
    assert.deepEqual([own.requests, own.tokens, total.requests], [1, 319000, 2]);
    assert.deepEqual(
      own.rows.map((part) => [part.source, part.model, part.effort, part.requests]),
      [['compact', 'claude-opus-5-6', 'max', 1]],
    );
  });

  test('--json gives the numbers', () => {
    const { code, out } = usage('--json', ...THREE_DAYS);
    assert.equal(code, 0);
    const summary = JSON.parse(out);
    assert.equal(summary.configDir, claude);
    assert.deepEqual(
      [summary.sessions, summary.total.requests, summary.total.tokens, summary.days.length],
      [3, 7, 869500, 3],
    );
    assert.deepEqual(summary.plans, { approved: 1, context: 200000, requests: 2, atMax: 1 });
    assert.deepEqual(
      summary.top.map((session) => session.id),
      [FIRST, FORK, SECOND],
    );
  });

  test('the last 7 days by default, and days without a request say so', () => {
    const { code, out, err } = usage();
    assert.deepEqual([code, err], [0, '']);
    const [title, nothing, ...rest] = lines(out);
    assert.match(title, /^ckit usage: \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d · 0 sessions under /);
    assert.equal(nothing, 'no answer of the model is recorded in these days');
    assert.deepEqual(rest, []);
  });

  test('a config directory without transcripts is reported', () => {
    const { code, out, err } = usage('--config-dir', path.join(base, 'absent'));
    assert.deepEqual([code, out], [1, '']);
    assert.match(err, /^ckit usage: no transcript under .*absent.projects\n$/);
  });

  test('--help, and a command line that cannot be read', () => {
    const help = usage('--help');
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit usage \[--days <n>\]/);
    const wrong = [
      [['--days', '0'], '--days needs a number of days'],
      [['--days', 'week'], '--days needs a number of days'],
      [['--days'], '--days needs a value'],
      [['--days', '3', '--since', '2026-01-05'], '--days and --since both name the first day'],
      [['--since', 'nope'], '--since needs a date such as 2026-11-25'],
      [['--since', '2026-01-08', '--until', '2026-01-05'], '--since must be before --until'],
      [['--bogus'], 'unknown option "--bogus"'],
      [[FIRST], `unknown argument "${FIRST}"`],
    ];
    for (const [args, message] of wrong) {
      const { code, out, err } = usage(...args);
      assert.deepEqual([code, out], [2, ''], args.join(' '));
      assert.ok(err.startsWith(`ckit usage: ${message}`), err);
      assert.match(err, /\nusage: ckit usage /);
    }
  });
});
