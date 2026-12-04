// Run: node --test src/lib/policy-text.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { readPolicyText } from './policy-text.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-policy-text-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const configDir = path.join(base, 'config');
const bundled = path.join(base, 'bundled', 'some-policy.md');
const ofUser = path.join(configDir, 'some-policy.md');
fs.mkdirSync(configDir);
fs.mkdirSync(path.dirname(bundled));
fs.writeFileSync(bundled, '\nBundled text\n\n');
const read = (custom = null) => readPolicyText(bundled, { custom, configDir });

describe('readPolicyText', () => {
  test('the bundled file, trimmed, when the user has none', () => {
    assert.equal(read(), 'Bundled text');
  });

  test('a file of the same name in the config directory replaces it', () => {
    fs.writeFileSync(ofUser, 'From the config directory\n');
    assert.equal(read(), 'From the config directory');
  });

  test('the file the config names comes before both', () => {
    const named = path.join(base, 'named.md');
    fs.writeFileSync(named, 'Named in the config\n');
    assert.equal(read(named), 'Named in the config');
  });

  test('an empty or missing file falls through to the next one', () => {
    const empty = path.join(base, 'empty.md');
    fs.writeFileSync(empty, '  \n');
    assert.equal(read(empty), 'From the config directory');
    assert.equal(read(path.join(base, 'missing.md')), 'From the config directory');
    fs.writeFileSync(ofUser, '');
    assert.equal(read(), 'Bundled text');
  });

  test('no readable file at all gives null', () => {
    assert.equal(readPolicyText(path.join(base, 'bundled', 'none.md'), { configDir }), null);
  });
});
