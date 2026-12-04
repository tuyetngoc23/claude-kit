// Run: node --test test/check-public.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../scripts/check-public.mjs', import.meta.url));
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-public-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

function check(name, files) {
  const dir = path.join(base, name);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  const run = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
  return { code: run.status, out: run.stdout + run.stderr };
}

// Patterns are assembled at run time so this file itself stays clean.
const homePath = ['/ho', 'me/someone/project'].join('');
const token = ['gh', 'p_', 'a'.repeat(30)].join('');
const branch = ['deve', 'lop'].join('');
const email = ['someone', '@corp.example.org'].join('');

describe('check-public', () => {
  test('a clean tree passes, including words that merely contain the patterns', () => {
    const run = check('clean', {
      'a.md': `development developer example@example.com\nprotected: main, ${branch}\n`,
      'src/b.mjs': 'export const x = 1;\n',
    });
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /clean/);
  });

  test('paths, tokens, branch names and env files are reported with their location', () => {
    const run = check('dirty', {
      'a.md': `see ${homePath}\n`,
      'b.mjs': `const t = '${token}';\nconst b = 'origin/${branch}';\n`,
      '.env': 'SECRET=1\n',
      'c.json': `{"mail": "${email}"}\n`,
    });
    assert.equal(run.code, 1);
    assert.match(run.out, /a\.md:1: home path/);
    assert.match(run.out, /b\.mjs:1: github token/);
    assert.match(run.out, /b\.mjs:2: internal branch/);
    assert.match(run.out, /\.env: env file/);
    assert.match(run.out, /c\.json:1: email/);
  });

  test('names listed in the untracked names file are reported', () => {
    const run = check('names', {
      '.check-public.local': '# private\nacme\n',
      'a.md': 'built for ACME\n',
    });
    assert.equal(run.code, 1);
    assert.match(run.out, /a\.md:1: internal name: ACME/);
    assert.doesNotMatch(run.out, /check-public\.local/);
  });
});
