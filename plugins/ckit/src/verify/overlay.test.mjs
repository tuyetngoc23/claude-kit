// Run: node --test src/verify/overlay.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-overlay-')));
const root = path.join(base, 'repo');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
const write = (rel, content) => fs.writeFileSync(path.join(root, rel), content);
const abs = (rel) => path.join(root, rel);
write('package.json', '{ "name": "fixture", "type": "module" }');
write(
  'tsconfig.json',
  JSON.stringify({
    compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' },
  }),
);
write('src/a.ts', 'export const one = 1;\nexport const two = 2;\n');
write('src/b.ts', "import { one, two } from './a';\nexport const sum: number = one + two;\n");
write('src/c.ts', "import { made } from './made/d';\nexport const c: string = made;\n");

// ckit reads its root once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const { extraRoots, overlayHost } = await import('./overlay.mjs');
const { collectErrors, typescriptDiagnostics } = await import('./adapters/shared.mjs');
const { node } = await import('./adapters/node.mjs');
const { compilerFor } = await import('../lib/typescript.mjs');
const ts = compilerFor(root).found?.module;
after(() => fs.rmSync(base, { recursive: true, force: true }));

const errors = (roots, overlay) => {
  const found = typescriptDiagnostics(ts, roots.map(abs), abs('tsconfig.json'), overlay);
  return collectErrors(ts, found, new Set(roots.map(abs)));
};

describe(
  'a type-check through an overlay',
  { skip: !ts && 'no TypeScript on this machine' },
  () => {
    test('sees the content it is given in place of the file', () => {
      assert.deepEqual(errors(['src/b.ts']), []);
      const staged = new Map([[abs('src/a.ts'), 'export const one = 1;\n']]);
      assert.match(errors(['src/b.ts'], staged).join('\n'), /^src\/b\.ts:1:\d+ TS2305 .*'two'/);
      // The working tree is as it was.
      assert.match(fs.readFileSync(abs('src/a.ts'), 'utf8'), /two/);
      assert.deepEqual(errors(['src/b.ts'], new Map()), []);
    });

    test('a file that counts as absent cannot be imported', () => {
      const gone = new Map([[abs('src/a.ts'), null]]);
      assert.match(errors(['src/b.ts'], gone).join('\n'), /TS2307 Cannot find module '\.\/a'/);
    });

    test('a file that exists only in the overlay can, with the directory it lies in', () => {
      assert.match(errors(['src/c.ts']).join('\n'), /TS2307/);
      const added = new Map([[abs('src/made/d.ts'), "export const made = 'x';\n"]]);
      assert.deepEqual(errors(['src/c.ts'], added), []);
      const wrong = new Map([[abs('src/made/d.ts'), 'export const made = 1;\n']]);
      assert.match(errors(['src/c.ts'], wrong).join('\n'), /^src\/c\.ts:2:\d+ TS2322/);
    });

    test('an adapter checks further roots along and keeps their errors apart', async () => {
      const entry = { rel: 'src/a.ts', abs: abs('src/a.ts'), current: 'x' };
      const config = { typecheck: {} };
      const overlay = new Map([[abs('src/a.ts'), 'export const one = 1;\n']]);
      const also = [abs('src/b.ts'), abs('src/a.ts'), abs('README.md'), path.join(base, 'x.ts')];
      const result = await node.types({ entries: [entry], dir: root, config, overlay, also });
      assert.deepEqual(result.errors, []);
      assert.match(result.also.join('\n'), /^src\/b\.ts:1:\d+ TS2305/);
      assert.equal(result.files, 2);
      const alone = await node.types({ entries: [], dir: root, config, also: [abs('src/b.ts')] });
      assert.deepEqual([alone.errors, alone.also], [[], []]);
    });
  },
);

describe('overlay helpers', () => {
  test('a host without an overlay is left as it is', () => {
    const host = { fileExists: () => true, readFile: () => 'x' };
    assert.equal(overlayHost(host, null), host);
    assert.equal(overlayHost(host, new Map()).readFile('a'), 'x');
  });

  test('extraRoots takes the matching files of the package that are not roots yet', () => {
    const also = [
      abs('src/b.ts'),
      abs('src/a.ts'),
      abs('src/types.d.ts'),
      abs('x.md'),
      '/else/y.ts',
    ];
    assert.deepEqual(extraRoots(also, [abs('src/a.ts')], root, /\.ts$/), [abs('src/b.ts')]);
  });
});
