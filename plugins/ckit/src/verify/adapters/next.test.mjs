// Run: node --test src/verify/adapters/next.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-next-')));
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.config');
const shop = path.join(root, 'shop');
const legacy = path.join(root, 'legacy');
const withSrc = path.join(root, 'with-src');
write(path.join(shop, 'package.json'), {
  name: 'shop',
  scripts: { build: 'next build --webpack && echo done' },
  dependencies: { next: '^16', react: '^19' },
  devDependencies: { vitest: '^3' },
});
write(path.join(shop, 'tsconfig.json'), { compilerOptions: { jsx: 'react-jsx' } });
write(
  path.join(shop, 'pages', 'index.tsx'),
  'export default function Home() {\n  return null;\n}\n',
);
write(path.join(shop, 'features', 'cart', 'useCart.ts'), 'export const useCart = () => 1;\n');
write(path.join(shop, 'messages', 'en.json'), {});
installNext(shop, '16.2.0');
write(path.join(legacy, 'package.json'), { name: 'legacy', dependencies: { next: '^14' } });
write(path.join(legacy, 'pages', 'index.tsx'), 'export default () => null;\n');
installNext(legacy, '14.1.0');
write(path.join(withSrc, 'package.json'), { name: 'with-src', dependencies: { next: '^16' } });
write(path.join(withSrc, 'src', 'features', 'a', 'A.tsx'), 'export const A = () => null;\n');
const { detectAdapter } = await import('./index.mjs');
const { next, nextBuildErrors } = await import('./next.mjs');
const { loadConfig } = await import('../../lib/config.mjs');
const { makeMatcher } = await import('../../lib/glob.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function installNext(dir, version) {
  write(path.join(dir, 'node_modules', 'next', 'package.json'), { name: 'next', version });
  write(path.join(dir, 'node_modules', 'next', 'dist', 'bin', 'next'), '#!/usr/bin/env node\n');
}

function entry(rel) {
  const abs = path.join(root, rel);
  const current = fs.readFileSync(abs, 'utf8');
  return { rel, abs, base: null, current, status: 'added', changed: new Set([1]) };
}

const entries = [entry('shop/pages/index.tsx')];
const configFor = (dir, overrides = {}) => ({
  ...loadConfig({ env: {}, adapterDefaults: next.defaults(dir) }),
  ...overrides,
});

describe('next adapter', () => {
  test('wins over vite for a package that depends on next', () => {
    assert.equal(detectAdapter(shop).name, 'next');
    assert.equal(detectAdapter(shop, { adapter: 'vite' }).name, 'vite');
  });

  test('defaults cover an app without src/ and one with it', () => {
    const flat = next.defaults(shop);
    const matches = makeMatcher(flat.src);
    assert.ok(matches('shop/pages/index.tsx'));
    assert.ok(matches('shop/features/cart/useCart.ts'));
    for (const rel of ['shop/.next/server/a.js', 'shop/next.config.js', 'shop/public/sw.js'])
      assert.ok(!matches(rel), rel);
    assert.deepEqual(flat.reuse.roots, ['shop']);
    assert.equal(flat.reuse.featureRoot, 'shop/features');
    assert.deepEqual(flat.i18n.files, ['messages/{lang}/{ns}.json', 'messages/{lang}.json']);
    assert.ok(flat.map.keyPackages.includes('next'));
    const nested = next.defaults(withSrc);
    assert.deepEqual(nested.src.include, ['**/src/**/*.{ts,tsx,js,jsx}']);
    assert.deepEqual(nested.reuse.roots, ['with-src/src']);
    assert.equal(nested.reuse.featureRoot, 'with-src/src/features');
    assert.deepEqual(next.defaults(root).reuse.roots, ['.']);
  });

  test('types and tests come from the vite adapter', async () => {
    const types = await next.types({ entries, dir: shop, config: configFor(shop), dryRun: true });
    assert.ok(types.commands.some((command) => /shop\/tsconfig\.json/.test(command)));
    const tests = await next.tests({ entries, dir: shop, config: configFor(shop), dryRun: true });
    assert.match(tests.skipped, /vitest is not installed/);
  });

  test('build runs next build with the flags of the build script', () => {
    const auto = next.build({ entries, dir: shop, config: configFor(shop), dryRun: true });
    assert.deepEqual(auto.commands, ['shop$ next build --webpack']);
    const custom = next.build({
      entries,
      dir: shop,
      config: configFor(shop, { build: { command: 'pnpm build' } }),
      dryRun: true,
    });
    assert.deepEqual(custom.commands, ['shop$ pnpm build']);
    const off = next.build({
      entries,
      dir: shop,
      config: configFor(shop, { build: { command: null } }),
      dryRun: true,
    });
    assert.match(off.skipped, /disabled/);
  });

  test('build is skipped where dev and build share .next, or next is missing', () => {
    const old = next.build({ entries, dir: legacy, config: configFor(legacy), dryRun: true });
    assert.match(old.skipped, /next 14 .*build\.command/);
    const missing = next.build({ entries, dir: withSrc, config: configFor(withSrc), dryRun: true });
    assert.match(missing.skipped, /next is not installed/);
  });

  test('build errors are attributed to the session files', () => {
    const output = [
      'Failed to compile.',
      '',
      './pages/index.tsx:2:10',
      "Type error: Type 'number' is not assignable to type 'string'.",
      '',
      './features/cart/useCart.ts',
      "Module not found: Can't resolve './missing'",
      '',
      './pages/index.tsx',
      '3:1  Warning: img elements must have an alt prop.',
    ].join('\n');
    const result = nextBuildErrors(output, entries, shop);
    assert.deepEqual(result.errors, [
      "shop/pages/index.tsx:2 Type error: Type 'number' is not assignable to type 'string'.",
    ]);
    assert.equal(result.others, 1);
  });
});
