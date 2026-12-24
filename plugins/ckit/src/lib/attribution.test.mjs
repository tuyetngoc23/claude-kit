// Run: node --test src/lib/attribution.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ATTRIBUTION_OFF, attributionState, describeAttribution } from './attribution.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-attribution-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

function configDir(name, settings) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  if (settings !== undefined)
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      typeof settings === 'string' ? settings : JSON.stringify(settings),
    );
  return dir;
}
const state = (name, settings) => attributionState(configDir(name, settings)).state;

describe("Claude Code's attribution setting", () => {
  test('what install.sh writes, and the short form of newer versions, switch it off', () => {
    assert.equal(state('written', { attribution: ATTRIBUTION_OFF }), 'off');
    assert.equal(state('short', { attribution: false }), 'off');
    assert.equal(state('texts', { attribution: { commit: '', pr: '' } }), 'off');
  });

  test('without the key, or without the file, Claude Code still asks for its line', () => {
    assert.equal(state('other', { model: 'x' }), 'unset');
    assert.equal(state('none'), 'unset');
  });

  test('a text of the user, or one half of it, counts as on', () => {
    assert.equal(state('own', { attribution: { commit: 'Made with care', pr: '' } }), 'on');
    assert.equal(state('half', { attribution: { commit: '' } }), 'on');
    assert.equal(state('true', { attribution: true }), 'on');
  });

  test('a file that is no JSON object is said to be unreadable', () => {
    assert.equal(state('broken', '{ "attribution": '), 'unreadable');
    assert.equal(state('list', []), 'unreadable');
  });

  test('each state is put into words with the file it was read from', () => {
    const dir = configDir('words', { attribution: ATTRIBUTION_OFF });
    const file = path.join(dir, 'settings.json');
    assert.equal(
      describeAttribution(attributionState(dir)),
      `attribution off: Claude Code asks for no line that credits Claude · ${file}`,
    );
    assert.match(
      describeAttribution({ file, state: 'unset' }),
      /^attribution not set: .* install\.sh turns it off · /,
    );
    assert.match(describeAttribution({ file, state: 'on' }), /^attribution set by you: /);
    assert.match(describeAttribution({ file, state: 'unreadable' }), /^attribution unknown: /);
  });
});
