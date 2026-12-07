// Vite / React / Storybook packages: tsc-style type-check, vitest or jest for related tests, vite build.
import fs from 'node:fs';
import path from 'node:path';
import { binPath, resolveFrom } from '../../lib/project.mjs';
import { packageJson, ROOT, toPosix } from '../../lib/root.mjs';
import { compilerFor } from '../../lib/typescript.mjs';
import { extraRoots } from '../overlay.mjs';
import {
  buildErrors,
  changedSources,
  collectErrors,
  describeCommand,
  firstExisting,
  relatedSpecs,
  runShell,
  skipped,
  spawnTool,
  tempDir,
  typescriptDiagnostics,
} from './shared.mjs';

const KEY_PACKAGES = [
  'react',
  'react-dom',
  'vite',
  'typescript',
  'vitest',
  'jest',
  'storybook',
  '@storybook/react',
  '@storybook/react-vite',
  'tailwindcss',
  'antd',
  '@mui/material',
  'zustand',
  '@reduxjs/toolkit',
  'i18next',
  'react-i18next',
  '@tanstack/react-router',
  '@tanstack/react-query',
  'react-router',
  'react-router-dom',
  'eslint',
  'prettier',
];

export const vite = {
  name: 'vite',
  detect: (deps) =>
    Boolean(
      deps.vite ||
      deps.react ||
      deps['react-dom'] ||
      deps.vitest ||
      deps.storybook ||
      Object.keys(deps).some((name) => name.startsWith('@storybook/')),
    ),
  defaults: (dir) => {
    const deps = allDeps(dir);
    const locales = firstExisting(dir, ['src/i18n/locales', 'src/locales', 'public/locales']);
    return {
      src: { include: ['**/src/**/*.{ts,tsx,js,jsx}'] },
      reuse: {
        featureRoot: fs.existsSync(path.join(dir, 'src', 'features')) ? 'src/features' : null,
        fileOrder: ['.util.', '.utils.', 'Api.', 'Store.', '.types.', '.tsx', '.jsx'],
        fileRoles: {
          hook: '(^|/)use[A-Z][^/]*\\.(ts|tsx|js|jsx)$',
          page: 'Page\\.(tsx|jsx)$',
          api: 'Api\\.(ts|js)$',
          store: '(Store|Slice)\\.(ts|js)$',
          route: '(^|/)routes?/',
          component: '(^|/)[A-Z][A-Za-z0-9]*\\.(tsx|jsx)$',
        },
      },
      i18n: {
        files: locales
          ? [
              `${toPosix(path.relative(dir, locales))}/{lang}/{ns}.json`,
              `${toPosix(path.relative(dir, locales))}/{lang}.json`,
            ]
          : [],
      },
      tests: { runner: deps.vitest ? 'vitest' : deps.jest ? 'jest' : 'auto' },
      map: { keyPackages: KEY_PACKAGES },
      policy: { protectedDirs: ['.vite', 'storybook-static'] },
    };
  },

  async types({ entries, dir, config, dryRun, overlay = null, also = [] }) {
    const own = changedSources(entries, dir, /\.(ts|tsx|mts|cts)$/).map((entry) => entry.abs);
    const extra = extraRoots(also, own, dir, /\.(ts|tsx|mts|cts)$/);
    const roots = [...own, ...extra];
    if (!roots.length) return skipped('no TypeScript changes');
    const tsconfig =
      (config.typecheck.tsconfig && path.resolve(dir, config.typecheck.tsconfig)) ||
      firstExisting(dir, ['tsconfig.app.json', 'tsconfig.json']);
    if (!tsconfig) return skipped('no tsconfig (JavaScript package)');
    const before = typeof config.typecheck.before === 'string' ? config.typecheck.before : null;
    const commands = [];
    if (before) commands.push(describeCommand(dir, [before]));
    commands.push(
      `tsc --noEmit -p ${path.relative(ROOT, tsconfig)} (program over ${roots.length} changed file(s))`,
    );
    if (dryRun) return { commands };
    const { found, reason } = compilerFor(dir);
    if (reason) return skipped(reason);
    const started = Date.now();
    let mode = `TypeScript ${found.version} (${path.basename(tsconfig)})`;
    if (before) {
      const run = runShell(before, dir);
      if (run.status !== 0)
        return {
          errors: [`typecheck.before failed (${before}): ${run.output.trim().split('\n').at(-1)}`],
          mode,
          files: roots.length,
          seconds: '0',
        };
      mode += `, after \`${before}\``;
    }
    const ts = found.module;
    const diagnostics = typescriptDiagnostics(ts, roots, tsconfig, overlay);
    const errors = collectErrors(ts, diagnostics, new Set(own.map((f) => path.resolve(f))));
    const others = collectErrors(ts, diagnostics, new Set(extra.map((f) => path.resolve(f))));
    if (!before && errors.some((e) => /Cannot find module '.*\.gen'|routeTree\.gen/.test(e)))
      errors.push(
        'hint: a generated file is missing; set typecheck.before to the generator command in the ckit project config',
      );
    return {
      errors,
      also: others,
      extra: extra.length,
      mode,
      files: roots.length,
      seconds: ((Date.now() - started) / 1000).toFixed(1),
    };
  },

  tests({ entries, dir, config, dryRun }) {
    const changed = changedSources(entries, dir);
    if (!changed.length) return skipped('no source changes in this package');
    const relFiles = changed.map((entry) => toPosix(path.relative(dir, entry.abs)));
    if (typeof config.tests.command === 'string') {
      const shown = config.tests.command.replace('{files}', relFiles.join(' '));
      if (dryRun) return { commands: [describeCommand(dir, [shown])], specs: relFiles };
      const run = runShell(shown, dir);
      return summarize(run, relFiles);
    }
    const runner = config.tests.runner === 'auto' ? detectRunner(dir) : config.tests.runner;
    if (runner === 'vitest') {
      const bin = findBin(dir, 'vitest', 'vitest.mjs');
      if (!bin) return skipped('vitest is not installed');
      const args = ['related', '--run', '--passWithNoTests', ...relFiles];
      if (dryRun) return { commands: [describeCommand(dir, ['vitest', ...args])], specs: relFiles };
      const run = spawnTool([process.execPath, bin, ...args], { cwd: dir });
      if (/No test files found/i.test(run.output))
        return skipped('no test files relate to the changes');
      return summarize(run, relFiles);
    }
    if (runner === 'jest') {
      const bin = findBin(dir, 'jest', path.join('bin', 'jest.js'));
      if (!bin) return skipped('jest is not installed');
      const args = ['--findRelatedTests', '--ci', '--passWithNoTests', ...relFiles];
      if (dryRun) return { commands: [describeCommand(dir, ['jest', ...args])], specs: relFiles };
      const run = spawnTool([process.execPath, bin, ...args], { cwd: dir });
      if (/No tests found/i.test(run.output)) return skipped('no test files relate to the changes');
      return summarize(run, relFiles);
    }
    const specs = relatedSpecs(entries, {
      specSuffixes: config.tests.specSuffixes,
      specMap: config.tests.specMap,
    });
    return skipped(
      specs.length
        ? `no test runner found for ${specs.length} related spec(s); set tests.command`
        : 'no test runner and no related test files',
    );
  },

  build({ entries, dir, config, dryRun }) {
    const setting = config.build.command;
    if (setting === null || setting === false) return skipped('build disabled (build.command)');
    const custom = typeof setting === 'string' && setting !== 'auto' ? setting : null;
    const bin = custom ? null : findBin(dir, 'vite', path.join('bin', 'vite.js'));
    if (!custom && !bin) return skipped('vite is not installed (set build.command)');
    const outDir = dryRun ? '<tmp>' : tempDir('ckit-build-');
    const shown = custom
      ? custom.replace('{outDir}', outDir)
      : ['vite', 'build', '--outDir', outDir, '--emptyOutDir'];
    if (dryRun) return { commands: [describeCommand(dir, custom ? [shown] : shown)] };
    try {
      const run = custom
        ? runShell(shown, dir)
        : spawnTool([process.execPath, bin, ...shown.slice(1)], { cwd: dir });
      const { errors, others } = buildErrors(run.output, entries);
      return { ok: run.status === 0, errors, others, failure: run.error ?? undefined };
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
};

function allDeps(dir) {
  const pkg = packageJson(dir);
  return { ...pkg.dependencies, ...pkg.devDependencies };
}

function detectRunner(dir) {
  if (findBin(dir, 'vitest', 'vitest.mjs')) return 'vitest';
  if (findBin(dir, 'jest', path.join('bin', 'jest.js'))) return 'jest';
  return null;
}

// The package's own copy first, then the repo root's (hoisted workspaces).
export function findBin(dir, name, file) {
  for (const base of new Set([dir, ROOT])) {
    const meta = resolveFrom(base, `${name}/package.json`);
    if (meta) {
      const candidate = path.join(path.dirname(meta), file);
      if (fs.existsSync(candidate)) return candidate;
    }
    const linked = binPath(base, name);
    if (fs.existsSync(linked)) return linked;
  }
  return null;
}

function summarize(run, specs) {
  const lines = run.output.split('\n').map((line) => line.trim());
  const summary =
    lines.filter((line) => /^(Tests|Test Files|Test Suites):/.test(line)).join(' · ') ||
    (run.status === 0 ? 'passed' : `exit ${run.status}${run.error ? ` (${run.error})` : ''}`);
  const failures = lines.filter(
    (line) => /^(FAIL|×|✗|●)\s/.test(line) || /AssertionError|Error:/.test(line),
  );
  return {
    ok: run.status === 0,
    specs,
    summary,
    details: run.status === 0 ? [] : [...new Set(failures)].slice(0, 10),
  };
}
