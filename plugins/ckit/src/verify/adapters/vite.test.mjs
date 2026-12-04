// Run: node --test src/verify/adapters/vite.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-vite-')));
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.config');
const app = path.join(root, 'apps', 'web');
const api = path.join(root, 'apps', 'api');
const ng = path.join(root, 'apps', 'ng');
write(path.join(root, 'package.json'), { name: 'mono', workspaces: ['apps/*'] });
write(path.join(app, 'package.json'), {
  name: 'web',
  dependencies: { react: '^18' },
  devDependencies: { vite: '^5', vitest: '^1' },
});
write(path.join(app, 'tsconfig.app.json'), {
  compilerOptions: { jsx: 'react-jsx' },
  include: ['src'],
});
write(path.join(app, 'src', 'features', 'todo', 'useTodo.ts'), 'export const useTodo = () => 1;\n');
write(path.join(app, 'src', 'i18n', 'locales', 'en', 'common.json'), {});
write(path.join(api, 'package.json'), { name: 'api', dependencies: { express: '^4' } });
write(path.join(api, 'src', 'server.js'), 'export const a = 1;\n');
write(path.join(ng, 'package.json'), { name: 'ng', dependencies: { '@angular/core': '^20' } });
const { detectAdapter } = await import('./index.mjs');
const { vite } = await import('./vite.mjs');
const { loadConfig } = await import('../../lib/config.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function entry(rel) {
  const abs = path.join(root, rel);
  const current = fs.readFileSync(abs, 'utf8');
  return { rel, abs, base: null, current, status: 'added', changed: new Set([1]) };
}

const entries = [entry('apps/web/src/features/todo/useTodo.ts')];
const configFor = (overrides = {}) =>
  merge(loadConfig({ env: {}, adapterDefaults: vite.defaults(app) }), overrides);
const merge = (target, source) => {
  for (const [key, value] of Object.entries(source))
    target[key] =
      value && typeof value === 'object' && !Array.isArray(value)
        ? merge({ ...target[key] }, value)
        : value;
  return target;
};

describe('adapter detection', () => {
  test('picks vite for React packages, angular for Angular, node otherwise', () => {
    assert.equal(detectAdapter(app).name, 'vite');
    assert.equal(detectAdapter(ng).name, 'angular');
    assert.equal(detectAdapter(api).name, 'node');
    assert.equal(detectAdapter(root).name, 'node');
    assert.equal(detectAdapter(app, { adapter: 'node' }).name, 'node');
  });
});

describe('vite adapter', () => {
  test('defaults discover the feature root and translation layout', () => {
    const defaults = vite.defaults(app);
    assert.equal(defaults.reuse.featureRoot, 'src/features');
    assert.ok(defaults.i18n.files.some((file) => file.includes('{lang}') && file.includes('{ns}')));
    assert.deepEqual(defaults.src.include, ['**/src/**/*.{ts,tsx,js,jsx}']);
    assert.equal(vite.defaults(api).reuse.featureRoot, null);
  });

  test('types dry-run names tsconfig.app.json and the before command', async () => {
    const plain = await vite.types({ entries, dir: app, config: configFor(), dryRun: true });
    assert.ok(
      plain.commands.some((command) => /tsconfig\.app\.json/.test(command)),
      plain.commands.join('\n'),
    );
    const generated = await vite.types({
      entries,
      dir: app,
      config: configFor({ typecheck: { before: 'bun run routes:generate' } }),
      dryRun: true,
    });
    assert.ok(generated.commands.some((command) => command.includes('bun run routes:generate')));
    const forced = await vite.types({
      entries,
      dir: app,
      config: configFor({ typecheck: { tsconfig: 'tsconfig.json' } }),
      dryRun: true,
    });
    assert.ok(forced.commands.some((command) => /tsconfig\.json/.test(command)));
  });

  test('types skips JavaScript-only changes and packages without tsconfig', async () => {
    const js = await vite.types({
      entries: [entry('apps/api/src/server.js')],
      dir: api,
      config: configFor(),
      dryRun: true,
    });
    assert.match(js.skipped, /no TypeScript changes/);
    const bare = await vite.types({
      entries: [entry('apps/api/src/server.js')].map((e) => ({
        ...e,
        rel: 'apps/api/src/server.ts',
        abs: e.abs.replace(/\.js$/, '.ts'),
      })),
      dir: api,
      config: configFor(),
      dryRun: true,
    });
    assert.match(bare.skipped, /no tsconfig/);
  });

  test('tests use tests.command when set, else the installed runner', async () => {
    const custom = await vite.tests({
      entries,
      dir: app,
      config: configFor({ tests: { command: 'vitest run {files}' } }),
      dryRun: true,
    });
    assert.match(custom.commands[0], /vitest run src\/features\/todo\/useTodo\.ts/);
    const missing = await vite.tests({ entries, dir: app, config: configFor(), dryRun: true });
    assert.match(missing.skipped, /vitest is not installed/);
    const none = await vite.tests({
      entries: [entry('apps/web/src/i18n/locales/en/common.json')],
      dir: app,
      config: configFor(),
      dryRun: true,
    });
    assert.match(none.skipped, /no source changes/);
  });

  test('build uses vite when installed, build.command otherwise', async () => {
    const missing = await vite.build({ entries, dir: app, config: configFor(), dryRun: true });
    assert.match(missing.skipped, /vite is not installed/);
    const storybook = await vite.build({
      entries,
      dir: app,
      config: configFor({ build: { command: 'storybook build -o {outDir}' } }),
      dryRun: true,
    });
    assert.match(storybook.commands[0], /storybook build -o \S+/);
    const off = await vite.build({
      entries,
      dir: app,
      config: configFor({ build: { command: null } }),
      dryRun: true,
    });
    assert.match(off.skipped, /disabled/);
  });
});
