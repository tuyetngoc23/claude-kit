// Run: node --test src/lib/herdr-resume.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { EFFORTS, reportResume, RESUME_SOURCE, resumeArgv, savedResumes } from './herdr-resume.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-resume-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const WORK = '/w/.claude-work';

describe('resumeArgv', () => {
  test('the session alone, or with the config directory and the effort it ran at', () => {
    assert.deepEqual(resumeArgv({ sessionId: 'abc-123' }), ['claude', '--resume', 'abc-123']);
    assert.deepEqual(resumeArgv({ sessionId: 'abc-123', configDir: WORK, effort: 'max' }), [
      ...['env', `CLAUDE_CONFIG_DIR=${WORK}`, 'claude', '--resume', 'abc-123'],
      ...['--effort', 'max'],
    ]);
    for (const effort of EFFORTS)
      assert.deepEqual(resumeArgv({ sessionId: 'a', effort }).slice(3), ['--effort', effort]);
  });

  test('a level the flag does not take is left out', () => {
    for (const effort of ['auto', 'MAX', '', null, undefined, 3, 'max --model x'])
      assert.deepEqual(resumeArgv({ sessionId: 'a', effort }), ['claude', '--resume', 'a']);
  });

  test('no command for a session id that is not one, or a directory herdr would refuse', () => {
    for (const sessionId of [undefined, '', 'a b', "a'b", 'a;b', '$(x)', '../x', '--help', 7])
      assert.equal(resumeArgv({ sessionId }), null, String(sessionId));
    const refused = ["/w/it's", '/w/a\nb', '/w/a\tb', '/w/a\x7fb', `/w/${'d'.repeat(8192)}`];
    for (const configDir of refused)
      assert.equal(resumeArgv({ sessionId: 'a', configDir }), null, configDir.slice(0, 20));
    // herdr quotes every word, so a space or a dollar sign in a path stays what it is.
    const spaced = resumeArgv({ sessionId: 'a', configDir: '/w/my dir/$x' });
    assert.equal(spaced[1], 'CLAUDE_CONFIG_DIR=/w/my dir/$x');
  });
});

describe('reportResume', () => {
  const transcript = path.join(base, 'session.jsonl');
  const calls = [];
  const answers = { ok: true };
  const herdr = (args) => {
    calls.push(args.join(' '));
    return { ok: answers.ok, missing: false, text: '' };
  };
  const report = (input, env = {}) => {
    calls.length = 0;
    const taken = reportResume({
      herdr,
      pane: 'w1:p7',
      seq: 42,
      env,
      input: { session_id: 'abc-123', hook_event_name: 'Stop', ...input },
    });
    return [taken, ...calls];
  };
  const HEAD = `pane report-agent-session w1:p7 --source ${RESUME_SOURCE} --agent claude --seq 42`;
  const answered = (effort) =>
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'assistant', isSidechain: false, effort, message: {} })}\n`,
    );

  test('the command of the session, with the config directory of its environment', () => {
    assert.deepEqual(report({}), [true, `${HEAD} -- claude --resume abc-123`]);
    assert.deepEqual(report({ effort: { level: 'max' } }, { CLAUDE_CONFIG_DIR: WORK }), [
      true,
      `${HEAD} -- env CLAUDE_CONFIG_DIR=${WORK} claude --resume abc-123 --effort max`,
    ]);
  });

  test('the effort of the event, and of the transcript for an event that names none', () => {
    answered('xhigh');
    const prompt = { hook_event_name: 'UserPromptSubmit', transcript_path: transcript };
    assert.deepEqual(report(prompt), [true, `${HEAD} -- claude --resume abc-123 --effort xhigh`]);
    assert.deepEqual(report({ ...prompt, effort: { level: 'low' } }), [
      true,
      `${HEAD} -- claude --resume abc-123 --effort low`,
    ]);
    const gone = { ...prompt, transcript_path: path.join(base, 'gone.jsonl') };
    assert.deepEqual(report(gone), [true, `${HEAD} -- claude --resume abc-123`]);
  });

  test('a session start only when it resumed a session', () => {
    const start = (source) => report({ hook_event_name: 'SessionStart', source });
    for (const source of ['startup', 'clear', 'compact', 'fork', undefined])
      assert.deepEqual(start(source), [false], String(source));
    assert.deepEqual(start('resume'), [true, `${HEAD} -- claude --resume abc-123`]);
  });

  test('nothing for a subagent, a headless run or a session id that is not one', () => {
    assert.deepEqual(report({ agent_id: 'a1' }), [false]);
    assert.deepEqual(report({}, { CLAUDE_CODE_SESSION_ATTENDED: '0' }), [false]);
    assert.equal(report({}, { CLAUDE_CODE_SESSION_ATTENDED: '1' }).length, 2);
    assert.deepEqual(report({ session_id: 'a b' }), [false]);
  });

  test('false when herdr does not take the command', () => {
    answers.ok = false;
    try {
      assert.deepEqual(report({}), [false, `${HEAD} -- claude --resume abc-123`]);
    } finally {
      answers.ok = true;
    }
  });
});

describe('savedResumes', () => {
  const file = path.join(base, 'session.json');
  const save = (value) =>
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  const ours = { source: RESUME_SOURCE, agent: 'claude', argv: ['claude', '--resume', 'a'] };
  const pane = (extra) => ({ cwd: '/w/app', ...extra });

  test('the panes of every workspace and tab, and those that hold the command of ckit', () => {
    // herdr's own integration leaves a session id beside the pane, which is no command.
    const theirs = { source: 'herdr:claude', agent: 'claude', kind: 'id', value: 'a' };
    const first = [
      { panes: { 1: pane({ agent_resume: ours }), 2: pane() } },
      { panes: { 3: pane({ agent_resume: ours, agent_session: theirs }) } },
    ];
    const other = { ...ours, source: 'other:tool' };
    const second = [
      { panes: { 4: pane({ agent_session: theirs }), 5: pane({ agent_resume: other }) } },
    ];
    save({ version: 3, workspaces: [{ tabs: first }, { tabs: second }] });
    assert.deepEqual(savedResumes(file), { panes: 5, resumed: 2 });
    save({ workspaces: [] });
    assert.deepEqual(savedResumes(file), { panes: 0, resumed: 0 });
  });

  test('null for a file that is missing or is not what herdr writes', () => {
    assert.equal(savedResumes(path.join(base, 'none.json')), null);
    const odd = ['', 'not json', 'null', '[]', '{}', '{"workspaces":{}}', '{"workspaces":[{}]}'];
    for (const text of [...odd, '{"workspaces":[null]}', '{"workspaces":[{"tabs":[{}]}]}']) {
      save(text);
      assert.equal(savedResumes(file), null, text);
    }
  });
});
