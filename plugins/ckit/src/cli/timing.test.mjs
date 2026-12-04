// Run: node --test src/cli/timing.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-timing-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const repo = path.join(base, 'repo');
const claude = path.join(base, 'claude');
fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// UTC makes the printed times and the day a date option names the same on every machine.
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
const ckit = (args, extra = {}) => {
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd: repo,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
const timing = (...args) => ckit(['timing', ...args]);

const FIRST = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECOND = 'bbbbbbbb-0000-4000-8000-000000000002';
const ELSEWHERE = 'cccccccc-0000-4000-8000-000000000003';
const TWIN = 'cccccccc-0000-4000-8000-000000000004';

// A session of 50 seconds on the given day of January 2026: a lookup, a plan approval that
// waits 30 seconds for the user, an edit and the answer.
function records(day, cwd) {
  const at = (seconds) => new Date(Date.UTC(2026, 0, day, 10, 0, seconds)).toISOString();
  const sent = (id, seconds) => ({
    type: 'api-request',
    id: `r${id}`,
    timestamp: at(seconds),
    querySource: 'repl_main_thread',
  });
  const said = (id, seconds, content, extra = {}) => ({
    type: 'assistant',
    isSidechain: false,
    cwd,
    version: '2.1.332',
    timestamp: at(seconds),
    requestRef: `r${id}`,
    effort: 'max',
    message: { id: `m${id}`, model: 'claude-test-1', content },
    ...extra,
  });
  const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const result = (id, seconds, source = 'config') => ({
    type: 'user',
    isSidechain: false,
    cwd,
    timestamp: at(seconds),
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'output' }] },
    permissionDecision: { decision: 'accept', source },
  });
  const typed = { kind: 'human' };
  return [
    { type: 'user', cwd, timestamp: at(0), origin: typed, message: { content: 'go' } },
    { type: 'permission-mode', permissionMode: 'plan' },
    sent(1, 1),
    said(1, 4, [{ type: 'thinking', thinking: '' }], { thinkingDurationMs: 2000 }),
    said(1, 6, [tool('c1', 'Bash', { command: 'grep -n x a.txt', description: 'Find x' })]),
    result('c1', 8),
    sent(2, 9),
    said(2, 12, [tool('c2', 'ExitPlanMode', {})]),
    result('c2', 42, 'user_temporary'),
    { type: 'permission-mode', permissionMode: 'auto' },
    sent(3, 43),
    said(3, 45, [tool('c3', 'Edit', { file_path: path.join(cwd, 'src', 'a.ts') })]),
    result('c3', 46),
    sent(4, 47),
    said(4, 50, [{ type: 'text', text: 'done' }]),
  ];
}

const COST = {
  type: 'cost-state',
  totalAPIDuration: 12000,
  totalToolDuration: 3000,
  totalDuration: 60000,
  totalCostUSD: 1.5,
};

function agent(day, cwd) {
  const at = (seconds) => new Date(Date.UTC(2026, 0, day, 10, 0, seconds)).toISOString();
  return [
    { type: 'api-request', id: 'r9', timestamp: at(20), querySource: 'agent:builtin:Explore' },
    {
      type: 'assistant',
      isSidechain: true,
      cwd,
      timestamp: at(30),
      requestRef: 'r9',
      effort: 'high',
      message: { id: 'm9', model: 'claude-test-2', content: [{ type: 'text', text: 'found' }] },
    },
  ];
}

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

const first = save('-w-app', FIRST, [...records(5, repo), COST]);
save('-w-app-sub', SECOND, records(7, path.join(repo, 'sub')));
save('-w-elsewhere', ELSEWHERE, records(8, path.join(base, 'elsewhere')));
const subagents = path.join(first.replace(/\.jsonl$/, ''), 'subagents');
fs.mkdirSync(subagents, { recursive: true });
fs.writeFileSync(
  path.join(subagents, 'agent-x1.jsonl'),
  `${agent(5, repo)
    .map((line) => JSON.stringify(line))
    .join('\n')}\n`,
);
fs.writeFileSync(path.join(subagents, 'agent-x1.meta.json'), '{"agentType":"Explore"}');

describe('ckit timing', () => {
  test('one session by its id: where the time went', () => {
    const { code, out } = timing(FIRST);
    assert.equal(code, 0);
    assert.deepEqual(out.trimEnd().split('\n'), [
      'ckit timing: session aaaaaaaa · 2026-01-05 10:00 to 2026-01-05 10:00 · Claude Code 2.1.332',
      'working      20.0s · model 13.0s (65%) · tools 3.0s (15%) · other 4.0s (20%)',
      'waiting      30.0s for you · questions and plan approval 30.0s',
      'model        4 requests · median 3.0s · p90 4.4s · longest 5.0s · thinking 15%',
      'effort       max on test-1 100%',
      'plan mode    2 requests · 8.0s, 62% of the model time',
      'tool use     3 requests with tool calls · one call in 100% · lookups only in 33%, 38% of the model time',
      'tools        3 calls · Bash 1 2.0s · Edit 1 1.0s · ExitPlanMode 1',
      'agents       1 run, 10.0s · Explore on test-2 at high ×1 avg 10.0s',
      'slowest      model 5.0s (thinking 2.0s), then Bash: Find x',
      '             model 3.0s, then ExitPlanMode',
      '             model 3.0s, then the answer',
      '             model 2.0s, then Edit: a.ts',
      '             Bash 2.0s: Find x',
      'claude code  API 12.0s with agents and helper calls · tools 3.0s · wall 1m00s · $1.50',
    ]);
  });

  test('without arguments: the most recent session of this directory, not of another', () => {
    const { code, out } = timing();
    assert.equal(code, 0);
    assert.match(out, /^ckit timing: session bbbbbbbb · 2026-01-07 10:00 /);
    assert.match(out, /^claude code  own totals not recorded$/m);
    assert.ok(out.trimEnd().split('\n').length <= 25);
  });

  test('the session Claude Code names in the environment comes first', () => {
    assert.match(timing().out, /session bbbbbbbb/);
    assert.match(ckit(['timing'], { CLAUDE_SESSION_ID: FIRST }).out, /session aaaaaaaa/);
  });

  test('a session of another directory is found by its id, or by the start of it', () => {
    assert.match(timing(ELSEWHERE).out, /^ckit timing: session cccccccc · 2026-01-08/);
    assert.match(timing('bbbbbbbb').out, /session bbbbbbbb/);
  });

  test('--last adds the sessions of this directory up', () => {
    const { code, out } = timing('--last', '5');
    assert.equal(code, 0);
    assert.match(out, /^ckit timing: 2 sessions · 2026-01-05 10:00 to 2026-01-07 10:00$/m);
    assert.match(out, /^model        8 requests · median 3\.0s /m);
    assert.match(
      out,
      /^slowest      model 5\.0s \(thinking 2\.0s\), then Bash: Find x \[\w{8}\]$/m,
    );
    assert.match(out, /\$1\.50 \(recorded for 1 of 2 sessions\)$/m);
    assert.match(timing('--last', '1').out, /session bbbbbbbb/);
  });

  test('--since and --until of one date split the sessions', () => {
    assert.match(timing('--since', '2026-01-06').out, /^ckit timing: session bbbbbbbb/);
    assert.match(timing('--until', '2026-01-06').out, /^ckit timing: session aaaaaaaa/);
    assert.match(timing('--since', '2026-01-05', '--until', '2026-01-08').out, /2 sessions/);
    const none = timing('--since', '2026-02-01');
    assert.equal(none.code, 1);
    assert.match(none.err, /^ckit timing: no session of .+ in that range under /);
  });

  test('--json gives the numbers', () => {
    const { sessions, summary } = JSON.parse(timing(FIRST, '--json').out);
    assert.deepEqual(
      [sessions.length, sessions[0].id, sessions[0].requests, sessions[0].agents],
      [1, FIRST, 4, 1],
    );
    assert.deepEqual(
      [summary.model.requests, summary.model.medianMs, summary.wall.total, summary.wall.model],
      [4, 3000, 50000, 13000],
    );
    assert.deepEqual(summary.agents, [
      { type: 'Explore', model: 'claude-test-2', effort: 'high', runs: 1, ms: 10000, requests: 1 },
    ]);
  });

  test('what cannot be found or read is said, with the exit code of its kind', () => {
    const unknown = timing('dddddddd');
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /^ckit timing: no transcript of session "dddddddd" under /);
    assert.equal(timing('aaaaaaa').code, 1);
    save('-w-elsewhere', TWIN, records(9, path.join(base, 'elsewhere')));
    const twins = timing('cccccccc');
    assert.equal(twins.code, 1);
    assert.match(twins.err, /"cccccccc" begins 2 session ids: give more of it/);
    assert.equal(timing(TWIN).code, 0);
    const empty = timing('--config-dir', path.join(base, 'nowhere'));
    assert.equal(empty.code, 1);
    assert.match(empty.err, /^ckit timing: no session of /);
  });

  test('a wrong option prints the usage and exits 2', () => {
    for (const args of [
      ['--last', '0'],
      ['--last'],
      ['--bogus'],
      ['--since', 'someday'],
      [FIRST, SECOND],
    ]) {
      const { code, err } = timing(...args);
      assert.equal(code, 2, args.join(' '));
      assert.match(err, /^ckit timing: .+\nusage: ckit timing \[session-id\]/);
    }
    const help = timing('--help');
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit timing/);
    assert.match(ckit(['--help']).out, /^ {2}timing\s+Show where the time of a session went/m);
  });

  test('a transcript without an answer says so', () => {
    const quiet = 'eeeeeeee-0000-4000-8000-000000000005';
    save('-w-app', quiet, records(10, repo).slice(0, 2));
    const { code, out } = timing(quiet);
    assert.equal(code, 0);
    assert.match(out, /^ckit timing: 1 session of .+\nno answer of the model is recorded\n$/);
  });
});
