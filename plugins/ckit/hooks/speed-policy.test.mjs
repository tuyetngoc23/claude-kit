// Run: node --test hooks/speed-policy.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'speed-policy-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const hook = fileURLToPath(new URL('./speed-policy.mjs', import.meta.url));

// Every run gets a config directory of its own, so no case reads the settings of another.
let dirs = 0;
function configDir(speedPolicy, files) {
  const dir = path.join(root, `config-${dirs++}`);
  fs.mkdirSync(dir);
  if (speedPolicy) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ speedPolicy }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

function run(payload, { speedPolicy = null, files = {}, env = {} } = {}) {
  const result = spawnSync(process.execPath, [hook], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: {
      ...process.env,
      CLAUDE_KIT_ROOT: root,
      CLAUDE_KIT_CONFIG_DIR: configDir(speedPolicy, files),
      CLAUDE_KIT_CONFIG: '',
      CLAUDE_KIT_SPEED_POLICY: '',
      // Never the settings of the person who runs the tests.
      CLAUDE_CONFIG_DIR: path.join(root, 'no-claude-settings'),
      ...env,
    },
    encoding: 'utf8',
  });
  assert.deepEqual([result.status, result.stderr], [0, '']);
  return result.stdout;
}

// A transcript whose latest answer read that many tokens, on that model.
function session(tokens, model = 'claude-opus-5-5') {
  const file = path.join(root, `session-${dirs++}.jsonl`);
  const usage = { input_tokens: 2, cache_creation_input_tokens: 998, cache_read_input_tokens: 0 };
  usage.cache_read_input_tokens = tokens - 1000;
  const answer = { parentUuid: null, isSidechain: false, message: { id: 'm1', model, usage } };
  const lines = [
    { ...answer, type: 'assistant' },
    { type: 'last-prompt', leafUuid: 'u1' },
  ];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

// Claude Code's own settings, where the option of the approval dialog is switched on.
function claudeDir(settings) {
  const dir = path.join(root, `claude-${dirs++}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
  return dir;
}

// A note must be the only key: plain text from these events would be read by the model.
const noteOf = (out) => {
  const json = JSON.parse(out);
  assert.deepEqual(Object.keys(json), ['systemMessage']);
  return json.systemMessage;
};
const approved = (extra = {}) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'ExitPlanMode',
  permission_mode: 'plan',
  effort: { level: 'max' },
  ...extra,
});
const planning = (tool_name, extra = {}) => ({
  hook_event_name: 'PreToolUse',
  tool_name,
  permission_mode: 'plan',
  effort: { level: 'high' },
  ...extra,
});
const asked = (extra) => planning('AskUserQuestion', extra);
const plansAtMax = { speedPolicy: { planEffort: 'max' } };

describe('the policy text', () => {
  test('SessionStart prints the text of the main session', () => {
    const out = run({ hook_event_name: 'SessionStart', source: 'startup' });
    assert.match(out, /^Speed policy \(ckit\):\n\n- A round trip to the model takes seconds/);
    assert.match(out, /\/ckit:split-work/);
    assert.match(out, /`ckit timing` shows where the time of a session went, `ckit usage` where/);
    assert.match(out, /`ckit usage` where the tokens went\.\n$/);
    assert.doesNotMatch(out, /planEffort/);
  });

  test('SubagentStart gives every agent the short text, as additional context', () => {
    const out = JSON.parse(run({ hook_event_name: 'SubagentStart', agent_type: 'Explore' }));
    assert.equal(out.hookSpecificOutput.hookEventName, 'SubagentStart');
    const text = out.hookSpecificOutput.additionalContext;
    assert.match(text, /^Speed policy \(ckit\):/);
    assert.match(text, /`file:line` and the line itself/);
    assert.doesNotMatch(text, /split-work|search agents/);
  });

  test('files of the user in the config directory replace both texts', () => {
    const files = { 'speed-policy.md': 'My rules\n', 'speed-policy-agent.md': 'Agent rules\n' };
    assert.equal(run({ hook_event_name: 'SessionStart' }, { files }), 'My rules\n');
    const out = JSON.parse(run({ hook_event_name: 'SubagentStart' }, { files }));
    assert.equal(out.hookSpecificOutput.additionalContext, 'Agent rules');
  });

  test('with planEffort the session is told how to start Plan agents', () => {
    const out = run({ hook_event_name: 'SessionStart' }, plansAtMax);
    assert.match(out, /\n- The user plans at effort max \(speedPolicy\.planEffort\): start every/);
    assert.match(out, /Plan agent with effort "max"\. Other agents keep their default effort\.\n$/);
    const odd = run({ hook_event_name: 'SessionStart' }, { speedPolicy: { planEffort: 'most' } });
    assert.doesNotMatch(odd, /planEffort/);
  });

  test('with exploreModel the session is told how to start Explore agents', () => {
    const speedPolicy = { planEffort: 'xhigh', exploreModel: 'sonnet' };
    const out = run({ hook_event_name: 'SessionStart' }, { speedPolicy });
    assert.match(
      out,
      /Plan agent with effort "xhigh"\. Other agents keep their default effort\.\n- /,
    );
    assert.match(out, /\n- The user runs searches on sonnet \(speedPolicy\.exploreModel\): start/);
    assert.match(
      out,
      /every Explore agent with model "sonnet"\. Other agents keep their model\.\n$/,
    );
    const odd = run({ hook_event_name: 'SessionStart' }, { speedPolicy: { exploreModel: 'gpt' } });
    assert.doesNotMatch(odd, /exploreModel/);
  });
});

describe('the note after a plan is approved', () => {
  test('at effort max the user is told once how to lower it', () => {
    const note = noteOf(run(approved()));
    assert.match(note, /^ckit: the plan was approved at effort max\./);
    assert.match(note, /\/effort xhigh takes effect at once/);
    assert.match(note, /speedPolicy\.effortNote: false/);
  });

  test('silent at another effort, for another tool, in a subagent, or when turned off', () => {
    assert.equal(run(approved({ effort: { level: 'xhigh' } })), '');
    assert.equal(run(approved({ effort: undefined })), '');
    assert.equal(run(approved({ tool_name: 'Bash' })), '');
    assert.equal(run(approved({ agent_id: 'a1', agent_type: 'Plan' })), '');
    assert.equal(run(approved(), { speedPolicy: { effortNote: false } }), '');
  });
});

describe('the note about the model after a plan is approved', () => {
  const builds = { speedPolicy: { buildModel: 'opus' } };
  const atXhigh = { effort: { level: 'xhigh' } };
  const on = (model, extra = {}) => approved({ transcript_path: session(1000, model), ...extra });
  const text =
    'ckit: the plan was approved on fable. /model opus builds it for less; the next request then reads the whole conversation again, once. (speedPolicy.buildModel: null turns this note off.)';

  test('a session on a costlier model is told the model to build with', () => {
    const lines = noteOf(run(on('claude-fable-5-2'), builds)).split('\n');
    assert.match(lines[0], /^ckit: the plan was approved at effort max\./);
    assert.deepEqual(lines.slice(1), [text]);
    assert.equal(noteOf(run(on('claude-fable-5-2', atXhigh), builds)), text);
    const sonnet = { speedPolicy: { buildModel: 'sonnet' } };
    assert.match(
      noteOf(run(on('claude-opus-5-5', atXhigh), sonnet)),
      /approved on opus\. \/model sonnet /,
    );
  });

  test('silent on that model or a cheaper one, on one it does not know, and in a subagent', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-test-1'])
      assert.equal(run(on(model, atXhigh), builds), '', model);
    assert.equal(run(on('claude-fable-5-2', { ...atXhigh, agent_id: 'a1' }), builds), '');
    assert.equal(run(on('claude-fable-5-2', { ...atXhigh, tool_name: 'Bash' }), builds), '');
  });

  test('silent without the setting, for one it does not know, and without a transcript', () => {
    assert.equal(run(on('claude-fable-5-2', atXhigh)), '');
    assert.equal(run(on('claude-fable-5-2', atXhigh), { speedPolicy: { buildModel: 'best' } }), '');
    assert.equal(run(approved(atXhigh), builds), '');
    assert.equal(
      run(approved({ ...atXhigh, transcript_path: path.join(root, 'gone') }), builds),
      '',
    );
  });
});

describe('the note before a large plan is approved', () => {
  const clears = { speedPolicy: { clearContextTokens: 250000 } };
  const plan = (tokens, extra = {}, model = undefined) =>
    planning('ExitPlanMode', { transcript_path: session(tokens, model), ...extra });
  const atMax = { effort: { level: 'max' } };

  test('from the limit on, the user is told what clearing the context saves', () => {
    assert.equal(
      noteOf(run(plan(262400), clears)),
      'ckit: this conversation holds 262K tokens, and every step of the build reads them again. "Clear context" in the approval dialog starts the build from the plan alone. The dialog offers it once "showClearContextOnPlanAccept": true is in settings.json.',
    );
    assert.match(noteOf(run(plan(250000), clears)), /^ckit: this conversation holds 250K tokens/);
  });

  test('how to switch the option on is left out once it is on', () => {
    const env = { CLAUDE_CONFIG_DIR: claudeDir({ showClearContextOnPlanAccept: true }) };
    assert.match(noteOf(run(plan(300000), { ...clears, env })), /from the plan alone\.$/);
    const off = { CLAUDE_CONFIG_DIR: claudeDir({ showClearContextOnPlanAccept: false }) };
    assert.match(noteOf(run(plan(300000), { ...clears, env: off })), /in settings\.json\.$/);
  });

  test('it names the effort and the model to build with, where they differ', () => {
    const speedPolicy = { clearContextTokens: 250000, buildModel: 'opus' };
    const fable = noteOf(run(plan(300000, atMax, 'claude-fable-5-2'), { speedPolicy }));
    assert.match(fable, /in settings\.json\. After approving: \/effort xhigh, \/model opus\.$/);
    assert.match(noteOf(run(plan(300000, atMax), { speedPolicy })), /g: \/effort xhigh\.$/);
    assert.match(
      noteOf(run(plan(300000, {}, 'claude-fable-5-2'), { speedPolicy })),
      /After approving: \/model opus\.$/,
    );
    assert.doesNotMatch(noteOf(run(plan(300000), { speedPolicy })), /After approving/);
    const quiet = { speedPolicy: { ...speedPolicy, effortNote: false } };
    assert.doesNotMatch(noteOf(run(plan(300000, atMax), quiet)), /After approving/);
  });

  test('it follows the note about the effort of the plan, on a line of its own', () => {
    const speedPolicy = { planEffort: 'max', clearContextTokens: 250000 };
    const lines = noteOf(run(plan(300000), { speedPolicy })).split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^ckit: this plan was written at effort high, below the max/);
    assert.match(lines[1], /^ckit: this conversation holds 300K tokens/);
  });

  test('silent below the limit, without one, outside plan mode, in a subagent, for a question', () => {
    assert.equal(run(plan(249999), clears), '');
    assert.equal(run(plan(900000)), '');
    assert.equal(run(plan(900000), { speedPolicy: { clearContextTokens: 'many' } }), '');
    assert.equal(run(plan(900000), { speedPolicy: { clearContextTokens: 0 } }), '');
    assert.equal(run(plan(900000, { permission_mode: 'auto' }), clears), '');
    assert.equal(run(plan(900000, { agent_id: 'a1' }), clears), '');
    assert.equal(run(asked({ transcript_path: session(900000) }), clears), '');
  });

  test('silent when the transcript is missing or names none', () => {
    assert.equal(run(planning('ExitPlanMode'), clears), '');
    const gone = planning('ExitPlanMode', { transcript_path: path.join(root, 'gone.jsonl') });
    assert.equal(run(gone, clears), '');
  });
});

describe('the note while planning below the chosen effort', () => {
  test('a question in plan mode tells the user which effort they chose for planning', () => {
    assert.equal(
      noteOf(run(asked(), plansAtMax)),
      'ckit: planning at effort high, below the max you chose for planning (speedPolicy.planEffort). /effort max takes effect at once.',
    );
    assert.match(
      noteOf(run(asked({ effort: { level: 'low' } }), { speedPolicy: { planEffort: 'high' } })),
      /planning at effort low, below the high you chose/,
    );
  });

  test('a plan written below it says so before the user approves', () => {
    assert.equal(
      noteOf(run(planning('ExitPlanMode'), plansAtMax)),
      'ckit: this plan was written at effort high, below the max you chose for planning (speedPolicy.planEffort). /effort max takes effect at once: keep planning to have the plan checked again.',
    );
  });

  test('silent without planEffort, at or above it, outside plan mode, or in a subagent', () => {
    assert.equal(run(asked()), '');
    assert.equal(run(asked({ effort: { level: 'max' } }), plansAtMax), '');
    assert.equal(
      run(asked({ effort: { level: 'max' } }), { speedPolicy: { planEffort: 'high' } }),
      '',
    );
    assert.equal(run(asked({ permission_mode: 'auto' }), plansAtMax), '');
    assert.equal(run(asked({ agent_id: 'a1' }), plansAtMax), '');
    assert.equal(run(planning('Bash'), plansAtMax), '');
  });

  test('silent for an effort or a setting it does not know', () => {
    assert.equal(run(asked({ effort: { level: 'turbo' } }), plansAtMax), '');
    assert.equal(run(asked({ effort: undefined }), plansAtMax), '');
    assert.equal(run(asked(), { speedPolicy: { planEffort: 'most' } }), '');
  });

  // Claude Code gives the prompt hook no effort, so a note there could only guess.
  test('a prompt gets no note, whatever it carries', () => {
    const prompt = { ...asked(), hook_event_name: 'UserPromptSubmit', prompt: 'next' };
    assert.equal(run(prompt, plansAtMax), '');
  });
});

describe('never in the way', () => {
  const events = [
    { hook_event_name: 'SessionStart' },
    { hook_event_name: 'SubagentStart', agent_type: 'Plan' },
    approved(),
    asked(),
    planning('ExitPlanMode'),
  ];

  test('CLAUDE_KIT_SPEED_POLICY=off and speedPolicy.enabled false silence every event', () => {
    for (const event of events) {
      assert.equal(run(event, { ...plansAtMax, env: { CLAUDE_KIT_SPEED_POLICY: 'off' } }), '');
      assert.equal(run(event, { speedPolicy: { enabled: false, planEffort: 'max' } }), '');
    }
  });

  test('other events, input that is not JSON and a broken config file: silent, exit 0', () => {
    assert.equal(run({ hook_event_name: 'PostToolUseFailure', tool_name: 'ExitPlanMode' }), '');
    assert.equal(run({ hook_event_name: 'Stop' }, plansAtMax), '');
    assert.equal(run('not json'), '');
    assert.equal(run(''), '');
    assert.equal(run('null'), '');
    const broken = { files: { 'config.json': '{ "speedPolicy": ' } };
    assert.match(run({ hook_event_name: 'SessionStart' }, broken), /^Speed policy \(ckit\):/);
  });
});

describe('wiring', () => {
  const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
  const isMine = (entry) => entry.args.some((arg) => arg.endsWith('/hooks/speed-policy.mjs'));
  const groupsOf = (event) => hooks[event].filter((group) => group.hooks.some(isMine));

  test('the plugin runs the hook for the four events it answers', () => {
    assert.deepEqual(
      Object.keys(hooks).filter((event) => groupsOf(event).length),
      ['SessionStart', 'SubagentStart', 'PreToolUse', 'PostToolUse'],
    );
    assert.deepEqual(
      ['SubagentStart', 'PreToolUse', 'PostToolUse'].map((event) => groupsOf(event)[0].matcher),
      [undefined, 'AskUserQuestion|ExitPlanMode', 'ExitPlanMode'],
    );
  });

  // A note has to reach the user before the next step, and a hook that fails must refuse nothing.
  test('it runs in the foreground, briefly, and is never a gate', () => {
    const entries = Object.keys(hooks).flatMap((event) =>
      groupsOf(event).flatMap((group) => group.hooks.filter(isMine)),
    );
    assert.equal(entries.length, 4);
    for (const entry of entries) {
      assert.deepEqual([entry.async, entry.onFailure], [undefined, undefined]);
      assert.ok(entry.timeout <= 5);
    }
  });
});
