// Run: node --test src/lib/model-presets.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-model-presets-')));
process.env.CLAUDE_KIT_ROOT = base;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'kit-config');
const {
  applyPreset,
  defaultConfigDir,
  describeStatus,
  environmentNotes,
  modelCall,
  modelVerdict,
  PRESETS,
  presetStatus,
  removePreset,
  SettingsError,
  STATE_FILE,
} = await import('./model-presets.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

let count = 0;
const layout = (value, indent = 2) => `${JSON.stringify(value, null, indent)}\n`;
// Every case gets its own Claude config directory, inside the temporary base and nowhere else.
function configDir(settings) {
  const dir = path.join(base, `claude-${++count}`);
  fs.mkdirSync(dir);
  if (settings !== undefined)
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      typeof settings === 'string' ? settings : layout(settings),
    );
  return dir;
}
const file = (dir) => path.join(dir, 'settings.json');
const text = (dir) => fs.readFileSync(file(dir), 'utf8');
const json = (dir) => JSON.parse(text(dir));
const records = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE)) : {});
const words = (line) =>
  line.split(' ').map((word) => ({ text: word, dynamic: word.includes('$') }));

test('the record of earlier values lives in the temporary state directory', () => {
  assert.ok(STATE_FILE.startsWith(base));
});

describe('presets', () => {
  test('are written with aliases only, so their versions follow Claude Code', () => {
    assert.deepEqual(PRESETS['opus-plan'].settings, { model: 'haiku', advisorModel: 'opus' });
    assert.deepEqual(PRESETS['fable-plan'].settings, { model: 'opusplan', advisorModel: 'fable' });
    for (const { settings, roles } of Object.values(PRESETS))
      for (const value of [...Object.values(settings), ...Object.values(roles)])
        assert.match(value, /^[a-z]+$/);
  });
});

describe('use', () => {
  test('creates settings.json with the two keys', () => {
    const dir = configDir();
    const result = applyPreset(dir, 'opus-plan');
    assert.equal(result.changed, true);
    assert.equal(text(dir), layout({ model: 'haiku', advisorModel: 'opus' }));
    assert.equal(records().files[file(dir)].preset, 'opus-plan');
  });

  test('keeps every other key, their order and the layout of the file', () => {
    const before = { permissions: { allow: ['Bash(ckit *)'] }, model: 'fable', env: { A: '1' } };
    const dir = configDir(JSON.stringify(before, null, 4));
    applyPreset(dir, 'fable-plan');
    const expected = { ...before, model: 'opusplan', advisorModel: 'fable' };
    assert.equal(text(dir), JSON.stringify(expected, null, 4));
    assert.deepEqual(Object.keys(json(dir)), ['permissions', 'model', 'env', 'advisorModel']);
  });

  test('a second run leaves the file as it is', () => {
    const dir = configDir({ model: 'fable' });
    applyPreset(dir, 'opus-plan');
    const first = text(dir);
    const again = applyPreset(dir, 'opus-plan');
    assert.equal(again.changed, false);
    assert.equal(text(dir), first);
    assert.deepEqual(records().files[file(dir)].previous, { model: 'fable', advisorModel: null });
  });

  test('a file it cannot understand is refused and left byte for byte', () => {
    for (const content of ['{ "model": "fable", }', '[]', '{ "model": 5 }', '// note\n{}']) {
      const dir = configDir(content);
      assert.throws(() => applyPreset(dir, 'opus-plan'), SettingsError, content);
      assert.equal(text(dir), content);
      assert.equal(records().files?.[file(dir)], undefined);
    }
  });

  test('a directory that is not there is refused, not created', () => {
    const missing = path.join(base, 'no-such-config-dir');
    assert.throws(() => applyPreset(missing, 'opus-plan'), /no such directory/);
    assert.equal(fs.existsSync(missing), false);
  });
});

describe('off', () => {
  test('puts back what was there, and removes a key that was not set', () => {
    const before = layout({ model: 'opus[1m]', env: { A: '1' } });
    const dir = configDir(before);
    applyPreset(dir, 'fable-plan');
    const result = removePreset(dir);
    assert.equal(result.changed, true);
    assert.deepEqual(result.after, { model: 'opus[1m]', advisorModel: null });
    assert.equal(text(dir), before);
    assert.equal(records().files[file(dir)], undefined);
  });

  test('from no settings back to no settings', () => {
    const dir = configDir();
    applyPreset(dir, 'opus-plan');
    removePreset(dir);
    assert.deepEqual(json(dir), {});
  });

  test('after two presets in a row it returns to what came before the first', () => {
    const dir = configDir({ model: 'fable' });
    applyPreset(dir, 'opus-plan');
    applyPreset(dir, 'fable-plan');
    removePreset(dir);
    assert.deepEqual(json(dir), { model: 'fable' });
  });

  test('a model the user picked in between is the one it returns to', () => {
    const dir = configDir({ model: 'fable' });
    applyPreset(dir, 'opus-plan');
    fs.writeFileSync(file(dir), layout({ ...json(dir), model: 'sonnet' }));
    applyPreset(dir, 'fable-plan');
    removePreset(dir);
    assert.deepEqual(json(dir), { model: 'sonnet' });
  });

  test('a key changed after use is kept and named', () => {
    const dir = configDir({ model: 'fable' });
    applyPreset(dir, 'opus-plan');
    fs.writeFileSync(file(dir), layout({ model: 'sonnet' }));
    const result = removePreset(dir);
    assert.deepEqual(result.kept, ['model', 'advisorModel']);
    assert.equal(result.changed, false);
    assert.deepEqual(json(dir), { model: 'sonnet' });
    assert.equal(presetStatus(dir).record, null);
  });

  test('without a record it clears a preset pair and touches nothing else', () => {
    const pair = configDir({ model: 'haiku', advisorModel: 'opus', theme: 'dark' });
    const cleared = removePreset(pair);
    assert.equal(cleared.recorded, false);
    assert.equal(cleared.preset, 'opus-plan');
    assert.deepEqual(json(pair), { theme: 'dark' });
    const other = configDir({ model: 'fable', advisorModel: 'opus' });
    const left = removePreset(other);
    assert.equal(left.preset, null);
    assert.equal(left.changed, false);
    assert.deepEqual(json(other), { model: 'fable', advisorModel: 'opus' });
  });
});

describe('several config directories', () => {
  test('each has its own settings and its own record', () => {
    const first = configDir({ model: 'opus' });
    const second = configDir({ model: 'fable' });
    applyPreset(first, 'opus-plan');
    assert.deepEqual(json(second), { model: 'fable' });
    assert.equal(presetStatus(second).record, null);
    assert.equal(presetStatus(first).active, 'opus-plan');
  });

  test('two that share one file through a link share the record, and the link stays', () => {
    const real = configDir({ model: 'fable' });
    const linked = configDir();
    fs.symlinkSync(file(real), file(linked));
    applyPreset(linked, 'opus-plan');
    assert.equal(fs.lstatSync(file(linked)).isSymbolicLink(), true);
    assert.equal(json(real).model, 'haiku');
    assert.equal(presetStatus(real).record.preset, 'opus-plan');
    removePreset(real);
    assert.deepEqual(json(linked), { model: 'fable' });
  });
});

describe('the record', () => {
  test('one that cannot be read stops use before the settings change', () => {
    const dir = configDir({ model: 'fable' });
    const saved = JSON.stringify(records());
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, 'not json');
    try {
      assert.throws(() => applyPreset(dir, 'opus-plan'), /model-presets\.json: it cannot be read/);
      assert.deepEqual(json(dir), { model: 'fable' });
      assert.match(describeStatus(presetStatus(dir)), /^unreadable/);
    } finally {
      fs.writeFileSync(STATE_FILE, saved === '{}' ? '{ "version": 1, "files": {} }' : saved);
    }
  });

  test('is dropped again when the settings could not be written', () => {
    const dir = configDir({ model: 'fable' });
    const blocked = `${file(dir)}.${process.pid}.tmp`;
    fs.mkdirSync(blocked);
    try {
      assert.throws(() => applyPreset(dir, 'opus-plan'), /it cannot be written/);
    } finally {
      fs.rmdirSync(blocked);
    }
    assert.deepEqual(json(dir), { model: 'fable' });
    assert.equal(records().files[file(dir)], undefined);
  });
});

describe('status', () => {
  test('names the preset, a pair set by hand, a change since, or nothing', () => {
    const dir = configDir({ model: 'fable' });
    assert.equal(describeStatus(presetStatus(dir)), 'none (model fable, advisorModel (unset))');
    applyPreset(dir, 'opus-plan');
    assert.equal(describeStatus(presetStatus(dir)), 'opus-plan');
    fs.writeFileSync(file(dir), layout({ model: 'haiku' }));
    assert.equal(
      describeStatus(presetStatus(dir)),
      'opus-plan, changed since: advisorModel is (unset)',
    );
    const byHand = configDir({ model: 'opusplan', advisorModel: 'fable' });
    assert.equal(describeStatus(presetStatus(byHand)), 'fable-plan (not set through ckit)');
  });

  test('says what keeps the advisor off and what replaces the model', () => {
    const settingsEnv = { DISABLE_TELEMETRY: '0', CLAUDE_CODE_USE_VERTEX: '0' };
    const env = { DO_NOT_TRACK: '0', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_MODEL: 'x' };
    const { blockers, overrides } = environmentNotes(settingsEnv, env);
    assert.deepEqual(blockers, [
      { name: 'DISABLE_TELEMETRY', source: 'settings.json env' },
      { name: 'CLAUDE_CODE_USE_BEDROCK', source: 'environment' },
    ]);
    assert.deepEqual(overrides, [{ name: 'ANTHROPIC_MODEL', source: 'environment' }]);
    assert.deepEqual(environmentNotes(undefined, {}), { blockers: [], overrides: [] });
  });

  test('the default config directory follows CLAUDE_CONFIG_DIR', () => {
    const elsewhere = path.join(base, 'elsewhere');
    assert.equal(defaultConfigDir({ CLAUDE_CONFIG_DIR: elsewhere }), elsewhere);
    assert.equal(defaultConfigDir({}), path.join(os.homedir(), '.claude'));
  });
});

describe('what the session guard reads', () => {
  const verdict = (line) => modelVerdict(modelCall(words(line)))?.decision ?? null;

  test('looking is free and a change asks', () => {
    for (const line of ['', 'status', 'status --config-dir $DIR', 'use --help', 'nonsense'])
      assert.equal(verdict(line), null, line);
    for (const line of ['use opus-plan', 'off', 'off --config-dir work', '--config-dir work use x'])
      assert.equal(verdict(line), 'ask', line);
  });

  test('a change that hides its target behind a variable is refused', () => {
    for (const line of ['use $PRESET', 'off --config-dir $DIR', '$ACTION opus-plan'])
      assert.equal(verdict(line), 'deny', line);
  });

  test('the command line is read the same way by the command itself', () => {
    const call = modelCall(words('--config-dir a use fable-plan --config-dir b --nope'));
    assert.deepEqual(
      { action: call.action, words: call.words, dirs: call.dirs, unknown: call.unknown },
      { action: 'use', words: ['fable-plan'], dirs: ['a', 'b'], unknown: '--nope' },
    );
    assert.equal(modelCall(words('--config-dir')).dirs[0], '');
  });
});
