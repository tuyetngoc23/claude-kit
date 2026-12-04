// Run: node --test src/cli/model.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-model-cli-')));
const home = path.join(base, 'home');
const claude = path.join(base, 'claude');
const work = path.join(base, 'claude-work');
for (const dir of [home, claude, work]) fs.mkdirSync(dir);
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));

// The machine's own Claude settings must stay out of reach: tests run inside Claude sessions
// too, where CLAUDE_CONFIG_DIR names the real config directory.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(ANTHROPIC_|CLAUDE_|DISABLE_|DO_NOT_TRACK$)/.test(name),
  ),
);
Object.assign(env, {
  HOME: home,
  CLAUDE_CONFIG_DIR: claude,
  CLAUDE_KIT_ROOT: base,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'kit-config'),
});
const ckit = (args, vars = {}) => {
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd: base,
    env: { ...env, ...vars },
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
const file = (dir) => path.join(dir, 'settings.json');
const json = (dir) => JSON.parse(fs.readFileSync(file(dir), 'utf8'));
const write = (dir, value) => fs.writeFileSync(file(dir), `${JSON.stringify(value, null, 2)}\n`);
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('ckit model', () => {
  test('is listed, explains itself, and starts with nothing set', () => {
    assert.match(ckit(['--help']).out, /^ {2}model\s+Switch model presets/m);
    const help = ckit(['model', '--help']);
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit model \[status\]/);
    const status = ckit(['model']);
    assert.equal(status.code, 0);
    assert.match(status.out, /opus-plan {3}plan sonnet · advise opus · implement haiku/);
    assert.match(status.out, /fable-plan {2}plan opus · advise fable · implement sonnet/);
    assert.ok(status.out.includes(`${file(claude)}: none (model (unset), advisorModel (unset))`));
  });

  test('use writes the default config directory and off puts the earlier values back', () => {
    write(claude, { model: 'fable', env: { GIT_OPTIONAL_LOCKS: '0' } });
    const before = fs.readFileSync(file(claude), 'utf8');
    const used = ckit(['model', 'use', 'opus-plan']);
    assert.equal(used.code, 0, used.err);
    assert.ok(used.out.includes(`updated ${file(claude)}: model fable → haiku`));
    assert.match(used.out, /advisorModel \(unset\) → opus/);
    assert.match(used.out, /Plan mode is where sonnet runs/);
    assert.match(used.out, /type `\/model haiku` and `\/advisor opus`/);
    assert.deepEqual(json(claude), {
      model: 'haiku',
      env: { GIT_OPTIONAL_LOCKS: '0' },
      advisorModel: 'opus',
    });
    assert.match(
      ckit(['model', 'use', 'opus-plan']).out,
      /^unchanged .+: it already has opus-plan/,
    );
    assert.ok(ckit(['model', 'status']).out.includes(`${file(claude)}: opus-plan\n`));
    assert.match(ckit(['doctor']).out, /^model preset opus-plan · /m);
    const off = ckit(['model', 'off']);
    assert.equal(off.code, 0, off.err);
    assert.match(off.out, /model haiku → fable, advisorModel opus → \(unset\)/);
    assert.equal(fs.readFileSync(file(claude), 'utf8'), before);
    assert.match(ckit(['model', 'off']).out, /no preset is active/);
    assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  });

  test('fable-plan says what is different about it', () => {
    const used = ckit(['model', 'use', 'fable-plan', '--config-dir', work]);
    assert.equal(used.code, 0, used.err);
    assert.match(used.out, /opus plans \(in plan mode\), fable advises, sonnet implements/);
    assert.match(used.out, /run `ckit model use fable-plan` again/);
    assert.match(used.out, /Past 200k tokens/);
    assert.deepEqual(json(work), { model: 'opusplan', advisorModel: 'fable' });
    const status = ckit(['model', 'status']);
    assert.ok(status.out.includes(`${file(work)}: fable-plan\n`), 'a recorded directory is listed');
    assert.match(status.out, /plan mode is where opus runs/);
    assert.equal(ckit(['model', 'off', '--config-dir', work]).code, 0);
    assert.deepEqual(json(work), {});
  });

  test('several directories: one that fails does not stop the others', () => {
    const broken = path.join(base, 'claude-broken');
    fs.mkdirSync(broken);
    fs.writeFileSync(file(broken), '{ "model": ');
    const missing = path.join(base, 'claude-missing');
    const args = ['--config-dir', broken, '--config-dir', work, '--config-dir', missing];
    const used = ckit(['model', 'use', 'opus-plan', ...args, '--config-dir', work]);
    assert.equal(used.code, 1);
    assert.match(used.err, /claude-broken.+it is not valid JSON/);
    assert.match(used.err, /claude-missing: no such directory/);
    assert.equal(used.out.match(/^updated /gm).length, 1, 'the same file is written once');
    assert.equal(fs.readFileSync(file(broken), 'utf8'), '{ "model": ');
    assert.equal(fs.existsSync(missing), false);
    assert.equal(json(work).model, 'haiku');
    assert.equal(ckit(['model', 'off', ...args]).code, 1);
    assert.deepEqual(json(work), {});
  });

  test('a change made after use is kept by off', () => {
    write(work, { model: 'opus' });
    ckit(['model', 'use', 'opus-plan', '--config-dir', work]);
    write(work, { model: 'sonnet', advisorModel: 'opus' });
    assert.match(
      ckit(['model', '--config-dir', work]).out,
      /opus-plan, changed since: model is sonnet/,
    );
    const off = ckit(['model', 'off', '--config-dir', work]);
    assert.match(off.out, /^kept model sonnet in .+: it was changed after `ckit model use`/m);
    assert.deepEqual(json(work), { model: 'sonnet' });
  });

  test('what keeps the advisor off is said, with where it is set', () => {
    write(work, { model: 'haiku', advisorModel: 'opus', env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
    const vars = { DISABLE_TELEMETRY: '0', ANTHROPIC_MODEL: 'claude-sonnet-5-5' };
    const status = ckit(['model', 'status', '--config-dir', work], vars).out;
    assert.match(status, /opus-plan \(not set through ckit\)/);
    assert.match(status, /advisor off: DISABLE_TELEMETRY is set \(environment\)/);
    assert.match(status, /advisor off: CLAUDE_CODE_USE_BEDROCK is set \(settings\.json env\)/);
    assert.match(status, /overridden: ANTHROPIC_MODEL is set \(environment\)/);
    fs.rmSync(file(work));
  });

  test('a project that sets its own model is named', () => {
    fs.mkdirSync(path.join(base, '.claude'));
    fs.writeFileSync(path.join(base, '.claude', 'settings.local.json'), '{ "model": "opus" }');
    const status = ckit(['model']).out;
    assert.match(status, /settings\.local\.json sets model: in this project it wins/);
    fs.rmSync(path.join(base, '.claude'), { recursive: true });
  });

  test('wrong names and options are usage errors and change nothing', () => {
    write(claude, { model: 'fable' });
    const wrong = ckit(['model', 'use', 'opusplan']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.err, /no preset "opusplan"; the presets are opus-plan and fable-plan/);
    assert.match(wrong.err, /"opusplan" is the Claude Code model that fable-plan sets/);
    for (const args of [
      ['use'],
      ['use', 'nope'],
      ['use', 'opus-plan', 'extra'],
      ['off', 'opus-plan'],
      ['switch'],
      ['use', 'opus-plan', '--force'],
      ['use', 'opus-plan', '--config-dir'],
    ])
      assert.equal(ckit(['model', ...args]).code, 2, args.join(' '));
    assert.deepEqual(json(claude), { model: 'fable' });
  });

  test('the session guard asks before a change and refuses where it cannot ask', () => {
    const asked = ckit(['policy', 'ckit model use opus-plan', 'ckit model off']);
    assert.equal(asked.code, 1);
    assert.match(asked.out, /^ask {3}ckit model use opus-plan\n {6}model preset: this writes/m);
    assert.equal(ckit(['policy', 'ckit model', 'ckit model status']).code, 0);
    const refused = ckit(['policy', '--mode', 'bypassPermissions', 'ckit model use opus-plan']);
    assert.equal(refused.code, 2);
    assert.match(refused.out, /\(bypassPermissions\) cannot ask the user/);
    assert.equal(ckit(['policy', '--installs', 'allow', 'ckit model off']).code, 1);
  });
});
