// Run: node --test test/install.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-install-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

// The part of install.sh that writes into files the user owns is a script for node: it is run
// here as install.sh runs it, without the rest of the installer.
const installer = fs.readFileSync(
  fileURLToPath(new URL('../../../install.sh', import.meta.url)),
  'utf8',
);
const script = /<<'JS'\n([\s\S]*?)\nJS\n/.exec(installer)[1];
const NEW = '2.1.358 (Claude Code)';

function merge(name, before, version = NEW) {
  const file = path.join(base, name, 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (before !== undefined)
    fs.writeFileSync(file, typeof before === 'string' ? before : JSON.stringify(before));
  const run = spawnSync(process.execPath, ['-', 'settings', file, version], {
    input: script,
    encoding: 'utf8',
  });
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  return { code: run.status, out: run.stdout, err: run.stderr, file, text };
}
const settings = (run) => JSON.parse(run.text);

describe('install.sh and settings.json', () => {
  test('a new file gets what ckit needs, and a second run changes nothing', () => {
    const first = merge('new');
    assert.equal(first.code, 0, first.err);
    assert.deepEqual(settings(first).permissions, { allow: ['Bash(ckit *)'] });
    assert.deepEqual(settings(first).attribution, { commit: '', pr: '', sessionUrl: false });
    assert.match(first.out, /^set "attribution" in .*settings\.json: Claude Code no longer asks/m);
    assert.match(first.out, /^updated .*settings\.json$/m);
    const second = merge('new');
    assert.equal(second.out, `unchanged ${second.file}\n`);
    assert.equal(second.text, first.text);
  });

  test('what the user has in the file stays', () => {
    const own = { model: 'x', permissions: { allow: ['Bash(ls *)'], deny: ['Bash(rm *)'] } };
    const run = merge('own', own);
    assert.equal(settings(run).model, 'x');
    assert.deepEqual(settings(run).permissions, {
      allow: ['Bash(ls *)', 'Bash(ckit *)'],
      deny: ['Bash(rm *)'],
    });
  });

  test('the /model row for opusplan is added once; only the text ckit wrote before is replaced', () => {
    const NOW = 'Use Opus in plan mode, Sonnet otherwise';
    const OLD = `${NOW} (ckit: add /advisor fable for fable-plan)`;
    const KEYS = ['', '_NAME', '_DESCRIPTION'].map(
      (tail) => `ANTHROPIC_CUSTOM_MODEL_OPTION${tail}`,
    );
    const row = (run) => KEYS.map((key) => settings(run).env[key]);
    const having = (value, text) => ({ env: { [KEYS[0]]: value, [KEYS[2]]: text } });
    assert.deepEqual(row(merge('row')), ['opusplan', 'Opus Plan Mode', NOW]);
    const renewed = merge('row-old', having('opusplan', OLD));
    assert.deepEqual(row(renewed), ['opusplan', undefined, NOW]);
    assert.match(renewed.out, /^changed the text of the Opus Plan Mode row in .*deprecated$/m);
    assert.equal(merge('row-old').out, `unchanged ${renewed.file}\n`);
    assert.equal(row(merge('row-own', having('opusplan', 'My row')))[2], 'My row');
    // A row for another model is the user's, whatever its text says.
    const other = merge('row-other', having('my-model', OLD));
    assert.deepEqual(row(other), ['my-model', undefined, OLD]);
    assert.match(other.out, /^kept .*ANTHROPIC_CUSTOM_MODEL_OPTION is "my-model"/m);
  });

  test('an attribution the user set is kept, with a note when it still asks for a line', () => {
    const text = { attribution: { commit: 'Made with care', pr: '' } };
    const kept = merge('text', text);
    assert.deepEqual(settings(kept).attribution, text.attribution);
    assert.match(kept.out, /^kept .*settings\.json: "attribution" is set, so Claude Code still/m);
    for (const [name, value] of [
      ['off', false],
      ['empty', { commit: '', pr: '' }],
    ]) {
      const run = merge(name, { attribution: value });
      assert.deepEqual(settings(run).attribution, value);
      assert.doesNotMatch(run.out, /attribution/);
    }
  });

  test('an older Claude Code gets no key it does not know', () => {
    assert.deepEqual(settings(merge('old', undefined, '2.1.182 (Claude Code)')).attribution, {
      commit: '',
      pr: '',
    });
    assert.deepEqual(settings(merge('edge', undefined, '2.1.183')).attribution, {
      commit: '',
      pr: '',
      sessionUrl: false,
    });
    assert.deepEqual(settings(merge('none', undefined, '')).attribution, { commit: '', pr: '' });
    assert.equal(settings(merge('next', undefined, '3.0.0')).attribution.sessionUrl, false);
  });

  test('a file that is no JSON object is left as it is', () => {
    for (const [name, text] of [
      ['broken', '{ "model": '],
      ['list', '[]'],
    ]) {
      const run = merge(name, text);
      assert.equal(run.code, 1, name);
      assert.equal(run.text, text);
      assert.match(run.err, /left as it is\. Fix it and run install\.sh again\./);
    }
  });
});
