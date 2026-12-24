// Run: node --test src/lib/claude-settings.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  defaultConfigDir,
  readSettings,
  serialize,
  SettingsError,
  settingsFile,
} from './claude-settings.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-claude-settings-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

let count = 0;
// Every case gets its own Claude config directory, inside the temporary base and nowhere else.
function configDir(content) {
  const dir = path.join(base, `claude-${++count}`);
  fs.mkdirSync(dir);
  if (content !== undefined) fs.writeFileSync(path.join(dir, 'settings.json'), content);
  return dir;
}
const file = (dir) => path.join(dir, 'settings.json');

describe('where the settings are', () => {
  test('the default config directory follows CLAUDE_CONFIG_DIR', () => {
    const elsewhere = path.join(base, 'elsewhere');
    assert.equal(defaultConfigDir({ CLAUDE_CONFIG_DIR: elsewhere }), elsewhere);
    assert.equal(defaultConfigDir({}), path.join(os.homedir(), '.claude'));
    assert.equal(defaultConfigDir({ CLAUDE_CONFIG_DIR: '' }), path.join(os.homedir(), '.claude'));
  });

  test('the file of a directory, whether it exists yet or not', () => {
    const empty = configDir();
    assert.equal(settingsFile(empty), file(empty));
    const filled = configDir('{}');
    assert.equal(settingsFile(filled), file(filled));
  });

  test('two directories that share one file through a link name the same file', () => {
    const real = configDir('{}');
    const linked = configDir();
    fs.symlinkSync(file(real), file(linked));
    assert.equal(settingsFile(linked), file(real));
    const through = path.join(base, 'link-to-directory');
    fs.symlinkSync(real, through);
    assert.equal(settingsFile(through), file(real));
  });

  test('a directory that is not there is refused, not created', () => {
    const missing = path.join(base, 'no-such-config-dir');
    assert.throws(() => settingsFile(missing), SettingsError);
    assert.throws(() => settingsFile(missing), /no-such-config-dir: no such directory$/);
    assert.throws(() => settingsFile(''), /\(empty\): no such directory$/);
    assert.throws(() => settingsFile(file(configDir('{}'))), /no such directory$/);
    assert.equal(fs.existsSync(missing), false);
  });
});

describe('what the settings hold', () => {
  test('the text as it is in the file, beside what it says', () => {
    const content = '{\n    "model": "fable",\n    "env": { "A": "1" }\n}';
    const dir = configDir(content);
    assert.deepEqual(readSettings(file(dir)), {
      text: content,
      data: { model: 'fable', env: { A: '1' } },
    });
  });

  test('a file that is missing or empty holds no setting', () => {
    assert.deepEqual(readSettings(file(configDir())), { text: '', data: {} });
    assert.deepEqual(readSettings(file(configDir(' \n'))), { text: ' \n', data: {} });
  });

  test('a file that is no JSON object is refused, with the file and the reason', () => {
    const refused = [
      ['{ "model": "fable", }', 'it is not valid JSON'],
      ['// note\n{}', 'it is not valid JSON'],
      ['[]', 'it is not a JSON object'],
      ['null', 'it is not a JSON object'],
      ['"text"', 'it is not a JSON object'],
    ];
    for (const [content, reason] of refused) {
      const target = file(configDir(content));
      const read = () => readSettings(target);
      assert.throws(read, SettingsError, content);
      assert.throws(read, (error) => error.message.startsWith(`${target}: ${reason}`), content);
    }
  });

  test('a file that cannot be read is refused as well', () => {
    const dir = configDir();
    fs.mkdirSync(file(dir));
    assert.throws(() => readSettings(file(dir)), /settings\.json: it cannot be read \(EISDIR\)$/);
  });

  test('what a key holds is the business of who reads it', () => {
    const dir = configDir('{ "model": 5, "advisorModel": null }');
    assert.deepEqual(readSettings(file(dir)).data, { model: 5, advisorModel: null });
  });
});

describe('writing settings back', () => {
  const data = { model: 'fable', env: { A: '1' } };

  test('the indentation and the final newline of the file are kept', () => {
    const four = JSON.stringify(data, null, 4);
    assert.equal(serialize(data, four), four);
    assert.equal(serialize(data, `${four}\n`), `${four}\n`);
    const tabs = JSON.stringify(data, null, '\t');
    assert.equal(serialize(data, `${tabs}\n`), `${tabs}\n`);
  });

  test('a new file, and one written on a single line, get two spaces and a final newline', () => {
    const two = `${JSON.stringify(data, null, 2)}\n`;
    assert.equal(serialize(data, ''), two);
    assert.equal(serialize(data, '{}\n'), two);
    assert.equal(serialize(data, '{"model":"opus"}'), two.trimEnd());
  });
});
