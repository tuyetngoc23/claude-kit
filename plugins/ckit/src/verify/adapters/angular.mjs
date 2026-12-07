// Angular CLI projects: NgtscProgram type-check with templates, Karma for related specs, dev build.
import fs from 'node:fs';
import path from 'node:path';
import { importFrom, ngCli } from '../../lib/project.mjs';
import { ROOT, toPosix } from '../../lib/root.mjs';
import { compilerFor } from '../../lib/typescript.mjs';
import { extraRoots, overlayHost } from '../overlay.mjs';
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

export const angular = {
  name: 'angular',
  detect: (deps) => Boolean(deps['@angular/core']),
  defaults: () => ({
    i18n: { files: ['src/assets/i18n/{lang}.json', 'src/assets/i18n/{ns}.{lang}.json'] },
    reuse: {
      featureRoot: 'src/app/features',
      fileOrder: [
        '.util.ts',
        '.service.ts',
        '.pipe.ts',
        '.model.ts',
        '.constants.ts',
        '.component.ts',
      ],
      fileRoles: { component: '\\.component\\.ts$', routes: '\\.routes\\.ts$' },
    },
    tests: { runner: 'karma', specSuffixes: ['.spec.ts'] },
    typecheck: { tsconfig: null },
    map: {
      keyPackages: [
        '@angular/core',
        '@angular/cli',
        '@angular-devkit/build-angular',
        '@angular/build',
        'typescript',
        'rxjs',
        'zone.js',
        'primeng',
        '@ngrx/store',
        '@ngx-translate/core',
        'tailwindcss',
        'karma',
        'jasmine-core',
        'eslint',
        'prettier',
      ],
    },
  }),

  async types({ entries, dir, config, dryRun, overlay = null, also = [] }) {
    const roots = new Set();
    // A template is checked through its component; its errors are reported for both files.
    const take = (files) => {
      const reported = new Set();
      for (const file of files) {
        const component = file.endsWith('.html') ? file.replace(/\.html$/, '.ts') : null;
        const plain = /\.ts$/.test(file) && !file.endsWith('.d.ts');
        if (!plain && !(component && fs.existsSync(component))) continue;
        roots.add(plain ? file : component);
        reported.add(file).add(plain ? file : component);
      }
      return reported;
    };
    const changed = entries.filter((entry) => entry.current !== null).map((entry) => entry.abs);
    const reported = take(changed);
    const others = take(extraRoots(also, [...reported], dir, /\.(ts|html)$/));
    reported.forEach((file) => others.delete(file));
    if (!roots.size) return skipped('no TypeScript or template changes');
    const tsconfig =
      (config.typecheck.tsconfig && path.resolve(dir, config.typecheck.tsconfig)) ||
      firstExisting(dir, ['tsconfig.spec.json', 'tsconfig.app.json', 'tsconfig.json']);
    if (!tsconfig) return skipped('no tsconfig found');
    if (dryRun)
      return {
        commands: [`NgtscProgram(${path.relative(ROOT, tsconfig)}) on ${roots.size} file(s)`],
      };
    const { found, reason } = compilerFor(dir);
    if (reason) return skipped(reason);
    const ts = found.module;
    const started = Date.now();
    let mode = 'Angular, TS + templates';
    let diagnostics;
    try {
      diagnostics = await angularDiagnostics(dir, [...roots], tsconfig, overlay);
    } catch (error) {
      mode = `TypeScript only, Angular compiler failed: ${String(error.message).split('\n')[0]}`;
      diagnostics = typescriptDiagnostics(ts, [...roots], tsconfig, overlay);
    }
    return {
      errors: collectErrors(ts, diagnostics, reported),
      also: collectErrors(ts, diagnostics, others),
      extra: others.size,
      mode,
      files: roots.size,
      seconds: ((Date.now() - started) / 1000).toFixed(1),
    };
  },

  // A per-session tsconfig under node_modules/.cache keeps Karma from compiling other sessions' specs.
  tests({ entries, dir, config, sessionId, dryRun }) {
    const specs = relatedSpecs(entries, {
      specSuffixes: config.tests.specSuffixes,
      specMap: config.tests.specMap,
    });
    if (!specs.length) return skipped('no related specs');
    if (typeof config.tests.command === 'string')
      return customTests(config.tests.command, specs, dir, dryRun);
    const cacheDir = path.join(dir, 'node_modules', '.cache', 'ckit', sessionId ?? 'adhoc');
    const tsconfig = path.join(cacheDir, 'tsconfig.spec.json');
    const args = [
      ngCli(dir),
      'test',
      '--watch=false',
      `--browsers=${config.tests.browser || 'ChromeHeadless'}`,
      '--progress=false',
      '--source-map=false',
      `--ts-config=${toPosix(path.relative(dir, tsconfig))}`,
      ...specs.map((spec) => `--include=${toPosix(path.relative(dir, path.join(ROOT, spec)))}`),
    ];
    if (dryRun) return { commands: [describeCommand(dir, ['node', ...args])], specs };
    if (!hasChrome()) return skipped('Chrome not found (set CHROME_BIN)');
    fs.mkdirSync(cacheDir, { recursive: true });
    const fromCache = (file) => toPosix(path.relative(cacheDir, path.resolve(dir, file)));
    const base = firstExisting(dir, ['tsconfig.spec.json', 'tsconfig.json']);
    fs.writeFileSync(
      tsconfig,
      `${JSON.stringify(
        {
          extends: fromCache(base ?? 'tsconfig.json'),
          compilerOptions: { outDir: fromCache('out-tsc/spec'), types: ['jasmine'] },
          files: specs.map((spec) => fromCache(path.join(ROOT, spec))),
          include: [],
        },
        null,
        2,
      )}\n`,
    );
    const run = spawnTool([process.execPath, ...args], { cwd: dir });
    const summary = run.output
      .match(/Executed \d+ of \d+.*$/gm)
      ?.at(-1)
      ?.trim();
    const failures = run.output
      .split('\n')
      .filter((line) => /\bFAILED\b/.test(line) && !/Executed \d+ of/.test(line));
    const errors = run.output
      .split('\n')
      .filter((line) => /\berror\b|Error:/i.test(line))
      .slice(0, 5);
    return {
      ok: run.status === 0,
      specs,
      summary: summary ?? run.error ?? 'no test summary',
      details: [
        ...new Set((failures.length ? failures : summary ? [] : errors).map((l) => l.trim())),
      ],
    };
  },

  build({ entries, dir, config, dryRun }) {
    const setting = config.build.command;
    if (setting === null || setting === false) return skipped('build disabled (build.command)');
    const custom = typeof setting === 'string' && setting !== 'auto' ? setting : null;
    const outDir = dryRun ? '<tmp>' : tempDir('ckit-build-');
    const argv = custom
      ? null
      : [
          process.execPath,
          ngCli(dir),
          'build',
          '--configuration',
          'development',
          `--output-path=${outDir}`,
          '--progress=false',
        ];
    const shown = custom
      ? custom.replace('{outDir}', outDir)
      : argv.slice(1).map((a) => (a === process.execPath ? 'node' : a));
    if (dryRun) return { commands: [describeCommand(dir, custom ? [shown] : ['node', ...shown])] };
    try {
      const run = custom ? runShell(shown, dir) : spawnTool(argv, { cwd: dir });
      const { errors, others } = buildErrors(run.output, entries);
      return { ok: run.status === 0, errors, others, failure: run.error ?? undefined };
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
};

async function angularDiagnostics(dir, roots, tsconfig, overlay) {
  const ng = await importFrom(dir, '@angular/compiler-cli');
  const config = ng.readConfiguration(tsconfig, { noEmit: true });
  const options = { ...config.options, noEmit: true };
  const host = overlayHost(ng.createCompilerHost({ options }), overlay);
  const program = new ng.NgtscProgram(roots, options, host);
  await program.loadNgStructureAsync();
  const diagnostics = [];
  for (const file of roots) {
    const source = program.getTsProgram().getSourceFile(file);
    if (!source) continue;
    diagnostics.push(
      ...program.getTsSyntacticDiagnostics(source),
      ...program.getTsSemanticDiagnostics(source),
      ...program.compiler.getDiagnosticsForFile(source, ng.OptimizeFor.SingleFile),
    );
  }
  return diagnostics;
}

function customTests(command, specs, dir, dryRun) {
  const shown = command.replace(
    '{files}',
    specs.map((s) => toPosix(path.relative(dir, path.join(ROOT, s)))).join(' '),
  );
  if (dryRun) return { commands: [describeCommand(dir, [shown])], specs };
  const run = runShell(shown, dir);
  return {
    ok: run.status === 0,
    specs,
    summary: run.status === 0 ? 'passed' : `exit ${run.status}`,
    details: run.status === 0 ? [] : run.output.trim().split('\n').slice(-8),
  };
}

function hasChrome() {
  if (process.env.CHROME_BIN) return fs.existsSync(process.env.CHROME_BIN);
  const known =
    {
      darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      win32: [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
        .filter(Boolean)
        .map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    }[process.platform] ?? [];
  if (known.some((file) => fs.existsSync(file))) return true;
  return (
    process.platform === 'linux' &&
    ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].some(
      (bin) => spawnTool(['which', bin]).status === 0,
    )
  );
}

export { changedSources };
