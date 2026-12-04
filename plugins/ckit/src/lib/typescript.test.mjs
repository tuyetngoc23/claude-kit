// Run: node --test src/lib/typescript.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-typescript-')));
process.env.CLAUDE_KIT_ROOT = base;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, '.state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, '.config');
const { compilerFor, loadTypescript, lookupTypescript } = await import('./typescript.mjs');
const { extractSymbols } = await import('../reuse/symbols.mjs');
const { node } = await import('../verify/adapters/node.mjs');
const { loadConfig } = await import('./config.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

// A package with one changed TypeScript file and, when `main` is given, a `typescript` of its own.
function project(name, version, main) {
  const dir = path.join(base, name);
  write(path.join(dir, 'package.json'), { name });
  write(path.join(dir, 'tsconfig.json'), { compilerOptions: { strict: true } });
  write(path.join(dir, 'src', 'a.ts'), 'export const a: number = 1;\n');
  if (main) {
    const own = path.join(dir, 'node_modules', 'typescript');
    write(path.join(own, 'package.json'), { name: 'typescript', version, exports: './main.cjs' });
    write(path.join(own, 'main.cjs'), main);
  }
  return dir;
}

const types = (dir) => {
  const abs = path.join(dir, 'src', 'a.ts');
  const current = fs.readFileSync(abs, 'utf8');
  const entry = { rel: path.relative(base, abs), abs, base: null, current, status: 'added' };
  const config = loadConfig({ env: {}, adapterDefaults: node.defaults(dir) });
  return node.types({ entries: [{ ...entry, changed: new Set([1]) }], dir, config });
};

// What npm serves as typescript 7: the package name gives a version and nothing to call.
const seven = project('seven', '7.0.2', "module.exports = { version: '7.0.2' };\n");
const five = project(
  'five',
  '5.0.0',
  "module.exports = { version: '5.0.0', createSourceFile() {} };\n",
);
const bare = project('bare');

describe('lookupTypescript', () => {
  test('CLAUDE_KIT_TYPESCRIPT=off uses none, not even the copy of the project', () => {
    assert.deepEqual(lookupTypescript({ dir: five, env: { CLAUDE_KIT_TYPESCRIPT: 'off' } }), {
      copy: null,
      own: null,
      off: true,
    });
  });

  test('the copy of the project comes first when it can be called', () => {
    const { copy, own } = lookupTypescript({ dir: five, env: {} });
    assert.deepEqual([copy.source, copy.version, copy.dir, own], ['project', '5.0.0', five, null]);
    assert.deepEqual(compilerFor(five), { found: copy });
  });

  test('a project without TypeScript is read and checked with the copy of the plugin', async () => {
    const { copy, own } = lookupTypescript({ dir: bare, env: {} });
    assert.deepEqual([copy.source, own], ['plugin', null]);
    assert.equal(loadTypescript({ dir: bare }), copy.module);
    const checked = await types(bare);
    assert.deepEqual([checked.errors, checked.files], [[], 1]);
    assert.match(checked.mode, /^TypeScript \d+\.\d+\.\d+ \(tsconfig\.json\)$/);
  });

  test('TypeScript 7 in the project: its code is read with another copy, its types are not checked', async () => {
    const { copy, own } = lookupTypescript({ dir: seven, env: {} });
    assert.deepEqual([copy.source, own], ['plugin', '7.0.2']);
    const file = path.join(seven, 'src', 'a.ts');
    const names = extractSymbols(fs.readFileSync(file, 'utf8'), { fileName: file });
    assert.deepEqual(
      names.map((symbol) => symbol.name),
      ['a'],
    );
    assert.match(compilerFor(seven).reason, /TypeScript 7\.0\.2 has no API ckit can call/);
    assert.match((await types(seven)).skipped, /TypeScript 7\.0\.2 .* its own tsc/);
  });
});
