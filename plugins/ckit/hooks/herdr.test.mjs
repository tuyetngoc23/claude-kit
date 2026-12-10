// Run: node --test hooks/herdr.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-hook-')));
const state = path.join(base, 'state');
const fakeBin = path.join(base, 'bin');
const log = path.join(base, 'herdr.log');
const transcript = path.join(base, 'transcript.jsonl');
const misses = path.join(state, 'herdr', 'misses');
const hook = fileURLToPath(new URL('./herdr.mjs', import.meta.url));
const agyScript = fileURLToPath(new URL('../config/herdr/agy-labels.sh', import.meta.url));
const PANE = 'w1:p7';

// Stands in for herdr: logs every call, and answers `agent get` with the next state of
// STUB_STATES (the last one repeats). With STUB_REFUSE it refuses a resume command.
function fakeHerdr() {
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  const { STUB_LOG, STUB_STATES = 'blocked', STUB_REFUSE } = process.env;
  const asked = fs
    .readFileSync(STUB_LOG, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('["agent","get"'));
  fs.appendFileSync(STUB_LOG, `${JSON.stringify(args)}\n`);
  const call = args.slice(0, 2).join(' ');
  if (STUB_REFUSE && call === 'pane report-agent-session') {
    console.error('{"error":{"code":"resume_not_accepted"}}');
    process.exit(1);
  }
  const states = STUB_STATES.split(',');
  const reply = {
    'agent get': {
      result: { agent: { agent_status: states[Math.min(asked.length, states.length - 1)] } },
    },
    'agent explain': {
      state: 'idle',
      manifest_version: '2026.1',
      manifest_source: 'remote:/a/private/path',
      matched_rule: { id: 'live_prompt_box', priority: 950, state: 'idle' },
    },
    'pane get': { result: { pane: { scroll: { viewport_rows: 12 } } } },
  }[call];
  if (reply) console.log(JSON.stringify(reply));
  if (call === 'pane read')
    console.log(Array.from({ length: 40 }, (_, row) => `row ${row + 1}`).join('\n'));
}

fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(path.join(fakeBin, 'herdr'), `#!/usr/bin/env node\n(${fakeHerdr})();\n`, {
  mode: 0o755,
});

const nodeDir = path.dirname(process.execPath);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(CLAUDE_|HERDR_)/.test(name)),
);
Object.assign(env, {
  PATH: [fakeBin, nodeDir, '/usr/bin', '/bin'].join(path.delimiter),
  CLAUDE_KIT_ROOT: base,
  CLAUDE_KIT_STATE_DIR: state,
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'kit-config'),
  CLAUDE_KIT_HERDR_CHECK_MS: '40',
  STUB_LOG: log,
});
const IN_PANE = { HERDR_ENV: '1', HERDR_PANE_ID: PANE };

const run = (payload, vars = IN_PANE, raw) =>
  spawnSync(process.execPath, [hook], {
    input: raw ?? JSON.stringify({ session_id: 'session-0001', cwd: base, ...payload }),
    env: { ...env, ...vars },
    encoding: 'utf8',
  });
const calls = () =>
  fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
// A report without its fixed head: [source, seq, ...labels], with the seq as a number.
const reports = () =>
  calls()
    .filter((args) => args[1] === 'report-metadata')
    .map((args) => {
      assert.deepEqual(args.slice(0, 4), ['pane', 'report-metadata', PANE, '--source']);
      assert.deepEqual([args[5], args[6], args[7]], ['--agent', 'claude', '--seq']);
      return [args[4].replace('ckit:claude-', ''), Number(args[8]), ...args.slice(9)];
    });
const labels = () => reports().map(([source, , ...rest]) => [source, ...rest].join(' '));
// The command of each resume report, without its fixed head.
const resumes = () =>
  calls()
    .filter((args) => args[1] === 'report-agent-session')
    .map((args) => {
      const head = ['pane', 'report-agent-session', PANE, '--source', 'ckit:claude-resume'];
      assert.deepEqual(args.slice(0, 8), [...head, '--agent', 'claude', '--seq']);
      assert.equal(args[9], '--');
      return args.slice(10).join(' ');
    });
const silent = (result) => {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
};
const decide = (answer) => {
  fs.mkdirSync(state, { recursive: true });
  const file = path.join(state, 'herdr.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, files: {}, decision: { answer, at: '' } }));
};
const ask = (tool, more = {}, vars = IN_PANE) =>
  run({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'toolu_01', ...more }, vars);

after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(state, { recursive: true, force: true });
  fs.writeFileSync(log, '');
  fs.writeFileSync(transcript, '');
  decide('applied');
});

describe('herdr label hook', () => {
  test('the plugin registers the hook for every event it handles, in the background', () => {
    const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
    const entries = Object.entries(hooks).flatMap(([event, groups]) =>
      groups.flatMap(({ matcher = '', hooks: list }) =>
        list
          .filter(({ args }) => args.some((arg) => arg.endsWith('/hooks/herdr.mjs')))
          .map((entry) => ({ event, matcher, background: entry.async === true, ...entry })),
      ),
    );
    const dialogs = 'AskUserQuestion|ExitPlanMode';
    assert.deepEqual(
      entries.map(({ event, matcher, background }) => [event, matcher, background]).sort(),
      [
        ['Elicitation', '', true],
        ['ElicitationResult', '', true],
        ['PermissionRequest', '', true],
        ['PostToolUse', dialogs, true],
        ['PostToolUseFailure', dialogs, true],
        ['PreToolUse', dialogs, true],
        // Not in the background: what it prints is the offer the session reads.
        ['SessionStart', '', false],
        ['Stop', '', true],
        ['UserPromptSubmit', '', true],
      ],
    );
    // The watch of a question sleeps for three checks of two seconds; its entry must outlast it.
    assert.ok(entries.find(({ event }) => event === 'PreToolUse').timeout >= 15);
  });

  test('does nothing outside a herdr pane, or on a machine that has not applied the profile', () => {
    for (const event of ['UserPromptSubmit', 'Stop', 'PermissionRequest', 'SessionStart'])
      silent(run({ hook_event_name: event, tool_name: 'Bash' }, {}));
    silent(run({ hook_event_name: 'Stop' }, { HERDR_ENV: '1' }));
    for (const answer of ['declined', 'off']) {
      decide(answer);
      for (const event of ['UserPromptSubmit', 'Stop', 'SessionStart'])
        silent(run({ hook_event_name: event }));
      silent(ask('AskUserQuestion'));
    }
    silent(run({}, IN_PANE, 'not json'));
    assert.deepEqual(calls(), []);
  });

  test('offers the profile at the session start, once, and stays silent on every other event', () => {
    fs.rmSync(state, { recursive: true, force: true });
    silent(run({ hook_event_name: 'UserPromptSubmit' }));
    const first = run({ hook_event_name: 'SessionStart', source: 'startup' });
    assert.equal(first.status, 0);
    assert.match(
      first.stdout,
      /^herdr profile \(ckit\): this machine runs herdr.+`ckit herdr apply`.+\n$/,
    );
    silent(run({ hook_event_name: 'SessionStart', source: 'resume' }));
    // No pane, but herdr on PATH: the machine uses herdr, so the offer is made there too.
    fs.rmSync(state, { recursive: true, force: true });
    assert.match(run({ hook_event_name: 'SessionStart' }, {}).stdout, /^herdr profile \(ckit\)/);
    fs.rmSync(state, { recursive: true, force: true });
    silent(run({ hook_event_name: 'SessionStart' }, { PATH: nodeDir }));
    assert.deepEqual(calls(), []);
  });

  test('a new prompt and a new session clear what the last turn left', () => {
    for (const event of ['SessionStart', 'UserPromptSubmit']) {
      fs.writeFileSync(log, '');
      const before = Date.now();
      silent(run({ hook_event_name: event }));
      const cleared = ['ask', 'bg', 'queue'].map((source) => `${source} --clear-state-labels`);
      assert.deepEqual(labels(), cleared, event);
      for (const [, seq] of reports()) assert.ok(seq >= before && seq <= Date.now(), `${seq}`);
    }
  });

  test('a permission prompt, an MCP form and their answers set and clear the reason', () => {
    const permission = (tool) => run({ hook_event_name: 'PermissionRequest', tool_name: tool });
    silent(permission('Bash'));
    silent(permission('mcp__claude_ai_Figma__get_screenshot'));
    silent(permission('mcp__github__create_issue'));
    silent(run({ hook_event_name: 'Elicitation' }));
    silent(run({ hook_event_name: 'ElicitationResult' }));
    for (const event of ['PostToolUse', 'PostToolUseFailure'])
      silent(run({ hook_event_name: event, tool_name: 'AskUserQuestion' }));
    // The two dialogs belong to PreToolUse; a tool it was not registered for is ignored there.
    silent(permission('ExitPlanMode'));
    silent(ask('Bash'));
    assert.deepEqual(labels(), [
      'ask --state-label blocked=🔐 permission · Bash',
      'ask --state-label blocked=🔐 permission · Figma get_screenshot',
      'ask --state-label blocked=🔐 permission · github create_issue',
      'ask --state-label blocked=💬 MCP input',
      'ask --clear-state-labels',
      'ask --clear-state-labels',
      'ask --clear-state-labels',
    ]);
  });

  test('the end of a turn says what still runs in the background', () => {
    const stop = (more) => {
      fs.writeFileSync(log, '');
      silent(run({ hook_event_name: 'Stop', ...more }));
      return labels();
    };
    const all = (text) =>
      ['idle', 'done', 'working'].map((name) => `--state-label ${name}=${text}`).join(' ');
    assert.deepEqual(stop({}), ['ask --clear-state-labels', 'bg --clear-state-labels']);
    const tasks = [{ type: 'subagent' }, { type: 'shell' }, { type: 'subagent' }, {}];
    assert.deepEqual(stop({ background_tasks: tasks }), [
      'ask --clear-state-labels',
      `bg ${all('⏳ bg: 1 task, 1 shell, 2 agent')}`,
    ]);
    assert.equal(
      stop({ background_tasks: [{ type: 'shell' }], session_crons: [{}] })[1],
      `bg ${all('⏳ bg: 1 shell +⏰')}`,
    );
    assert.equal(stop({ session_crons: [{}, {}] })[1], `bg ${all('⏰ 2 scheduled')}`);
    assert.equal(
      stop({ background_tasks: 'none', session_crons: null })[1],
      'bg --clear-state-labels',
    );
  });

  test('a question that herdr sees as blocked gets its label and nothing more', () => {
    silent(ask('AskUserQuestion'));
    silent(ask('ExitPlanMode'));
    assert.deepEqual(labels(), [
      'ask --state-label blocked=❓ question',
      'ask --state-label blocked=📋 plan approval',
    ]);
    assert.equal(calls().filter((args) => args[0] === 'agent').length, 2);
    assert.equal(fs.existsSync(misses), false);
  });

  test('a question that herdr takes for an idle prompt is labeled for the state herdr shows', () => {
    silent(
      ask('AskUserQuestion', { transcript_path: transcript }, { ...IN_PANE, STUB_STATES: 'idle' }),
    );
    const [first, fallback, background, ...rest] = reports();
    assert.deepEqual(rest, []);
    assert.deepEqual(first.slice(2), ['--state-label', 'blocked=❓ question']);
    assert.deepEqual(fallback.slice(2), [
      ...['--state-label', 'blocked=❓ question', '--state-label', 'idle=❓ question'],
      ...['--state-label', 'done=❓ question'],
    ]);
    assert.deepEqual(background.slice(2), ['--clear-state-labels']);
    assert.deepEqual([first[0], fallback[0], background[0]], ['ask', 'ask', 'bg']);
    // Late reports are numbered from the start of the run, so the answer's clear outranks them.
    assert.deepEqual([fallback[1], background[1]], [first[1] + 1, first[1] + 1]);

    const [file, ...others] = fs.readdirSync(misses);
    assert.deepEqual(others, []);
    const miss = JSON.parse(fs.readFileSync(path.join(misses, file), 'utf8'));
    assert.deepEqual(
      {
        ...miss,
        at: typeof miss.at,
        screen: [miss.screen.length, miss.screen[0], miss.screen.at(-1)],
      },
      {
        at: 'string',
        tool: 'AskUserQuestion',
        shown: 'idle',
        rule: { id: 'live_prompt_box', priority: 950, state: 'idle' },
        manifest: '2026.1',
        rows: 12,
        screen: [30, 'row 11', 'row 40'],
      },
    );
  });

  test('the fallback goes away when herdr corrects itself, and never starts once the dialog is answered', () => {
    const states = (list) => ({ ...IN_PANE, STUB_STATES: list });
    silent(ask('ExitPlanMode', {}, states('done,blocked')));
    assert.deepEqual(labels().slice(1), [
      'ask --state-label blocked=📋 plan approval --state-label idle=📋 plan approval --state-label done=📋 plan approval',
      'bg --clear-state-labels',
      'ask --state-label blocked=📋 plan approval',
    ]);
    assert.equal(reports().at(-1)[1], reports()[0][1] + 2);

    fs.writeFileSync(log, '');
    silent(ask('AskUserQuestion', {}, states('working')));
    assert.match(labels()[1], /--state-label working=❓ question$/);

    // The answer lands in the transcript while the first check is still waiting.
    fs.writeFileSync(log, '');
    const result = { type: 'tool_result', tool_use_id: 'toolu_01', content: 'answered' };
    const lines = [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_01' }] } },
      { type: 'user', message: { content: [result] } },
    ];
    fs.writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    silent(ask('AskUserQuestion', { transcript_path: transcript }, states('idle')));
    assert.deepEqual(labels(), ['ask --state-label blocked=❓ question']);
    assert.equal(calls().filter((args) => args[0] === 'agent').length, 0);

    // A mention of the id that is not the tool result does not count as an answer.
    fs.writeFileSync(log, '');
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'attachment', tool_use_id: 'toolu_01' })}\n`,
    );
    silent(ask('AskUserQuestion', { transcript_path: transcript }, states('idle')));
    assert.equal(labels().length, 3);
  });

  test('only the five latest misses are kept', () => {
    fs.mkdirSync(misses, { recursive: true });
    for (let day = 1; day <= 6; day++)
      fs.writeFileSync(path.join(misses, `2020-01-0${day}.json`), '{}');
    silent(ask('AskUserQuestion', {}, { ...IN_PANE, STUB_STATES: 'idle' }));
    const kept = fs.readdirSync(misses).sort();
    assert.equal(kept.length, 5);
    assert.deepEqual(kept.slice(0, 4), [
      '2020-01-03.json',
      '2020-01-04.json',
      '2020-01-05.json',
      '2020-01-06.json',
    ]);
  });
});

describe('herdr resume command', () => {
  const WORK = '/w/.claude-work';

  test('every event of the session tells herdr how to reopen it, after the labels', () => {
    const before = Date.now();
    const events = [
      ['UserPromptSubmit'],
      ['PermissionRequest', 'Bash'],
      ['PostToolUse', 'AskUserQuestion'],
      ['Stop'],
    ];
    for (const [event, tool] of events) {
      fs.writeFileSync(log, '');
      silent(run({ hook_event_name: event, tool_name: tool }));
      assert.deepEqual(resumes(), ['claude --resume session-0001'], event);
      const last = calls().at(-1);
      assert.equal(last[1], 'report-agent-session', event);
      assert.ok(Number(last[8]) >= before && Number(last[8]) <= Date.now(), last[8]);
    }
  });

  test('the command carries the config directory and the effort of the session', () => {
    const vars = { ...IN_PANE, CLAUDE_CONFIG_DIR: WORK };
    silent(run({ hook_event_name: 'Stop', effort: { level: 'max' } }, vars));
    // A prompt is told no effort: the last answer in the transcript names it.
    const answer = { type: 'assistant', isSidechain: false, effort: 'xhigh', message: {} };
    fs.writeFileSync(transcript, `${JSON.stringify(answer)}\n`);
    silent(run({ hook_event_name: 'UserPromptSubmit', transcript_path: transcript }, vars));
    assert.deepEqual(resumes(), [
      `env CLAUDE_CONFIG_DIR=${WORK} claude --resume session-0001 --effort max`,
      `env CLAUDE_CONFIG_DIR=${WORK} claude --resume session-0001 --effort xhigh`,
    ]);
  });

  test('a session start reports only a session that was resumed', () => {
    for (const source of ['startup', 'clear', 'compact'])
      silent(run({ hook_event_name: 'SessionStart', source }));
    assert.deepEqual(resumes(), []);
    silent(run({ hook_event_name: 'SessionStart', source: 'resume' }));
    assert.deepEqual(resumes(), ['claude --resume session-0001']);
  });

  test('a subagent and a headless run set labels and report no command', () => {
    silent(run({ hook_event_name: 'Stop', agent_id: 'a1' }));
    silent(run({ hook_event_name: 'Stop' }, { ...IN_PANE, CLAUDE_CODE_SESSION_ATTENDED: '0' }));
    assert.equal(labels().length, 4);
    assert.deepEqual(resumes(), []);
  });

  test('a herdr that refuses the command leaves the hook silent and the labels in place', () => {
    silent(run({ hook_event_name: 'Stop' }, { ...IN_PANE, STUB_REFUSE: '1' }));
    assert.deepEqual(labels(), ['ask --clear-state-labels', 'bg --clear-state-labels']);
    assert.equal(resumes().length, 1);
  });
});

describe('Antigravity label script', () => {
  const agy = (event, input = '{}', vars = IN_PANE) =>
    spawnSync('sh', [agyScript, event], { input, env: { ...env, ...vars }, encoding: 'utf8' });
  const sent = () =>
    calls().map((args) => {
      assert.deepEqual(args.slice(0, 4), ['pane', 'report-metadata', PANE, '--source']);
      assert.deepEqual(args.slice(5, 7), ['--agent', 'agy']);
      return [args[4].replace('ckit:agy-', ''), ...args.slice(7)].join(' ');
    });
  const neutral = (result) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{}\n');
    assert.equal(result.stderr, '');
  };

  test('always answers with an empty JSON object, and reports only inside a herdr pane', () => {
    for (const event of ['question', 'permission', 'answered', 'stop', 'unknown', ''])
      neutral(agy(event, '{"toolCall":{"name":"ask_question"}}', {}));
    assert.deepEqual(calls(), []);
    neutral(agy('question'));
    neutral(agy('permission'));
    neutral(agy('answered'));
    neutral(agy('unknown'));
    assert.deepEqual(sent(), [
      'ask --state-label blocked=❓ question',
      'ask --state-label blocked=🔐 permission',
      'ask --clear-state-labels',
    ]);
  });

  test('a stop with background work still running says so', () => {
    const stop = (input) => {
      fs.writeFileSync(log, '');
      neutral(agy('stop', input));
      return sent();
    };
    const busy = [
      'ask --clear-state-labels',
      'bg --state-label idle=⏳ background work --state-label done=⏳ background work',
    ];
    const idle = ['ask --clear-state-labels', 'bg --clear-state-labels'];
    assert.deepEqual(stop('{"terminationReason":"NO_TOOL_CALL","fullyIdle":true}'), idle);
    assert.deepEqual(stop('{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true}'), idle);
    assert.deepEqual(stop('{"terminationReason":"NO_TOOL_CALL","fullyIdle":false}'), busy);
    assert.deepEqual(stop('{"terminationReason":"NO_TOOL_CALL"}'), busy);
  });

  test('does not fail when herdr is gone', () => {
    neutral(
      agy('question', '{}', {
        ...IN_PANE,
        PATH: '/usr/bin:/bin',
        HERDR_BIN_PATH: '/nonexistent/herdr',
      }),
    );
  });
});
