// Run: node --test src/reuse/inventory.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// A JavaScript project without TypeScript, with code in backend/src and at the top level.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-inventory-')));
const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
write('package.json', '{ "name": "shop" }\n');
write('backend/src/mailer.js', 'export function sendWelcome(email) {\n  return email;\n}\n');
git('add', '.');
git('commit', '-q', '-m', 'init');
write(
  'backend/src/mailer.js',
  'export function sendWelcome(email) {\n  return email;\n}\n\nexport function sendInvite(email, link) {\n  return `${email} ${link}`;\n}\n',
);
write('bot.js', "export const COMMANDS = ['ping', 'help'];\n");
const env = {
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: path.join(root, '.ckit-state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(root, '.ckit-config'),
  CLAUDE_KIT_TYPESCRIPT: 'off',
};
Object.assign(process.env, env);
const { buildInventory, readerNotes } = await import('./inventory.mjs');
const { loadConfig } = await import('../lib/config.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('buildInventory without TypeScript', () => {
  test('reads changed files anywhere in the repository with the built-in reader', () => {
    const inventory = buildInventory({ config: loadConfig({ env: {} }) });
    assert.equal(inventory.files, 2);
    assert.deepEqual(
      inventory.symbols.map((symbol) => `${symbol.rel} ${symbol.key} ${symbol.change}`).sort(),
      ['backend/src/mailer.js sendInvite new', 'bot.js COMMANDS new'],
    );
    assert.deepEqual(inventory.unread, []);
    assert.deepEqual(readerNotes(inventory), ['built-in reader: 2 file(s) (no TypeScript)']);
  });

  test('ckit reuse names the reader in its first line', () => {
    const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
    const run = spawnSync(process.execPath, [bin, 'reuse', '--all'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.stdout,
      /^parallel-reuse: 2 changed source file\(s\) vs HEAD \w+ \| built-in reader: 2 file\(s\) \(no TypeScript\)/,
    );
    assert.match(run.stdout, /\+ sendInvite\(email, link\) :5/);
  });
});
