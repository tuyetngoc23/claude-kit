// Fallback for plain Node packages: tsc when a tsconfig exists, `node --test` or tests.command, no build.
import path from 'node:path';
import { packageJson, ROOT } from '../../lib/root.mjs';
import { compilerFor } from '../../lib/typescript.mjs';
import { extraRoots } from '../overlay.mjs';
import {
  changedSources,
  collectErrors,
  describeCommand,
  firstExisting,
  runShell,
  skipped,
  spawnTool,
  typescriptDiagnostics,
} from './shared.mjs';

export const node = {
  name: 'node',
  detect: () => true,
  defaults: () => ({
    map: {
      keyPackages: [
        'typescript',
        'express',
        'fastify',
        'mongoose',
        'prisma',
        'eslint',
        'prettier',
        'vitest',
        'jest',
      ],
    },
  }),

  types({ entries, dir, config, dryRun, overlay = null, also = [] }) {
    const own = changedSources(entries, dir, /\.(ts|mts|cts)$/).map((entry) => entry.abs);
    const extra = extraRoots(also, own, dir, /\.(ts|mts|cts)$/);
    const roots = [...own, ...extra];
    if (!roots.length) return skipped('no TypeScript changes');
    const tsconfig =
      (config.typecheck.tsconfig && path.resolve(dir, config.typecheck.tsconfig)) ||
      firstExisting(dir, ['tsconfig.json']);
    if (!tsconfig) return skipped('no tsconfig (JavaScript package)');
    if (dryRun)
      return {
        commands: [
          `tsc --noEmit -p ${path.relative(ROOT, tsconfig)} (${roots.length} changed file(s))`,
        ],
      };
    const { found, reason } = compilerFor(dir);
    if (reason) return skipped(reason);
    const started = Date.now();
    const ts = found.module;
    const diagnostics = typescriptDiagnostics(ts, roots, tsconfig, overlay);
    return {
      errors: collectErrors(ts, diagnostics, new Set(own.map((f) => path.resolve(f)))),
      also: collectErrors(ts, diagnostics, new Set(extra.map((f) => path.resolve(f)))),
      extra: extra.length,
      mode: `TypeScript ${found.version} (${path.basename(tsconfig)})`,
      files: roots.length,
      seconds: ((Date.now() - started) / 1000).toFixed(1),
    };
  },

  tests({ entries, dir, config, dryRun }) {
    const changed = changedSources(entries, dir);
    if (!changed.length) return skipped('no source changes in this package');
    const script = packageJson(dir).scripts?.test ?? '';
    const command =
      typeof config.tests.command === 'string'
        ? config.tests.command.replace(
            '{files}',
            changed.map((e) => path.relative(dir, e.abs)).join(' '),
          )
        : /\bnode\s+(--test|--experimental-test)/.test(script)
          ? script
          : null;
    if (!command) return skipped('no test runner (set tests.command in the ckit project config)');
    if (dryRun) return { commands: [describeCommand(dir, [command])] };
    const run = runShell(command, dir);
    const lines = run.output.split('\n').map((line) => line.trim());
    const summary =
      lines.filter((line) => /^ℹ (tests|pass|fail) /.test(line)).join(' · ') ||
      (run.status === 0 ? 'passed' : `exit ${run.status}`);
    return {
      ok: run.status === 0,
      specs: changed.map((e) => e.rel),
      summary,
      details:
        run.status === 0 ? [] : lines.filter((line) => /^(✖|not ok)/.test(line)).slice(0, 10),
    };
  },

  build({ config, dir, dryRun }) {
    if (typeof config.build.command !== 'string' || config.build.command === 'auto')
      return skipped('no build for a plain Node package (set build.command)');
    if (dryRun) return { commands: [describeCommand(dir, [config.build.command])] };
    const run = runShell(config.build.command, dir);
    return {
      ok: run.status === 0,
      errors: run.status === 0 ? [] : run.output.trim().split('\n').slice(-5),
      others: 0,
    };
  },
};

export { spawnTool };
