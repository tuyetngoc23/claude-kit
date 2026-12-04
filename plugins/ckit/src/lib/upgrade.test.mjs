// Run: node --test src/lib/upgrade.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-upgrade-')));
process.env.CLAUDE_KIT_STATE_DIR = state;
const { stateVersion, upgradeState } = await import('./upgrade.mjs');
const { compareVersions, isVersion, pluginVersion } = await import('./version.mjs');

const stamp = path.join(state, 'version.json');
const stampText = () => fs.readFileSync(stamp, 'utf8');
after(() => fs.rmSync(state, { recursive: true, force: true }));

describe('version helpers', () => {
  test('pluginVersion reads the manifest Claude Code updates by', () => {
    assert.ok(isVersion(pluginVersion()), pluginVersion());
  });

  test('compareVersions orders by number, and what is not a version sorts lowest', () => {
    assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
    assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
    assert.equal(compareVersions('2.3.4', '2.3.4'), 0);
    assert.equal(compareVersions(null, '0.0.0'), -1);
    assert.equal(compareVersions('1.2', '0.0.1'), -1);
    assert.equal(compareVersions('9.9.9-beta', '0.0.1'), -1);
    assert.equal(compareVersions(undefined, 'soon'), 0);
  });
});

describe('upgradeState', () => {
  beforeEach(() => fs.rmSync(stamp, { recursive: true, force: true }));

  test('a first session stamps the state and says nothing', () => {
    assert.equal(stateVersion(), null);
    const result = upgradeState({ version: '0.2.0' });
    assert.deepEqual(result, { from: null, version: '0.2.0', notice: null });
    const written = JSON.parse(stampText());
    assert.deepEqual({ ...written, at: null }, { version: '0.2.0', previous: null, at: null });
    assert.ok(!Number.isNaN(Date.parse(written.at)), written.at);
  });

  test('the first session after an update says so, and only that one', () => {
    fs.writeFileSync(stamp, JSON.stringify({ version: '0.1.0' }));
    const { from, notice } = upgradeState({ version: '0.2.0' });
    assert.equal(from, '0.1.0');
    const changelog = /^ckit updated 0\.1\.0 → 0\.2\.0\. What changed: (.+CHANGELOG\.md)$/.exec(
      notice,
    );
    assert.ok(changelog, notice);
    assert.ok(
      fs.existsSync(changelog[1]),
      `${changelog[1]} is the file the notice sends the user to`,
    );
    assert.equal(JSON.parse(stampText()).previous, '0.1.0');
    assert.equal(stateVersion(), '0.2.0');
    assert.equal(upgradeState({ version: '0.2.0' }).notice, null);
  });

  test('an older copy leaves the stamp of a newer one alone and stays quiet', () => {
    fs.writeFileSync(stamp, JSON.stringify({ version: '9.9.9' }));
    const before = stampText();
    assert.deepEqual(upgradeState({ version: '0.2.0' }), {
      from: '9.9.9',
      version: '0.2.0',
      notice: null,
    });
    assert.equal(stampText(), before);
  });

  test('a damaged stamp is written again without a notice', () => {
    for (const text of ['not json', '{"version": "soon"}', '{"version": 3}', '[]', '']) {
      fs.writeFileSync(stamp, text);
      assert.equal(upgradeState({ version: '0.2.0' }).notice, null, text);
      assert.equal(stateVersion(), '0.2.0', text);
    }
  });

  test('a copy without a readable version changes nothing', () => {
    fs.writeFileSync(stamp, JSON.stringify({ version: '0.1.0' }));
    const before = stampText();
    assert.equal(upgradeState({ version: '?' }).notice, null);
    assert.equal(stampText(), before);
  });

  test('every step runs on every start, and one that fails does not stop the others', () => {
    const ran = [];
    const steps = [
      { name: 'first', run: () => ran.push('first') },
      {
        name: 'broken',
        run: () => {
          throw new Error('boom');
        },
      },
      { name: 'last', run: () => ran.push('last') },
    ];
    const start = () => upgradeState({ version: '0.2.0', steps });
    assert.equal(
      start().notice,
      'ckit: could not bring older state up to date: broken (boom). Run `ckit doctor`.',
    );
    assert.equal(stateVersion(), '0.2.0');
    start();
    assert.deepEqual(ran, ['first', 'last', 'first', 'last']);
  });

  test('a stamp that cannot be written is reported instead of thrown', () => {
    fs.mkdirSync(stamp);
    const { notice } = upgradeState({ version: '0.2.0' });
    assert.match(notice, /^ckit: could not record its version in the state directory \(.+\)\.$/);
  });
});
