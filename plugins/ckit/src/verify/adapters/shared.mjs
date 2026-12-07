// Helpers every adapter shares: running tools, locating specs and tsconfigs, TypeScript diagnostics.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compile } from '../../lib/glob.mjs';
import { firstLine, stripAnsi } from '../../lib/project.mjs';
import { ROOT, toPosix } from '../../lib/root.mjs';
import { overlayHost } from '../overlay.mjs';

export const TOOL_TIMEOUT_MS = 15 * 60_000;
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|html|scss|css|vue|svelte)$/;

export function spawnTool(argv, { cwd, env = {}, timeout = TOOL_TIMEOUT_MS, shell = false } = {}) {
  const run = spawnSync(argv[0], argv.slice(1), {
    cwd,
    shell,
    env: { ...process.env, CI: '1', FORCE_COLOR: '0', NG_CLI_ANALYTICS: 'false', ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
  const output = stripAnsi(`${run.stdout ?? ''}\n${run.stderr ?? ''}`);
  return { status: run.status, output, error: run.error?.message ?? null };
}

export function runShell(command, cwd) {
  return spawnTool([command], { cwd, shell: true });
}

export const relDir = (dir) => path.relative(ROOT, dir) || '.';
export const describeCommand = (dir, argv) => `${relDir(dir)}$ ${argv.join(' ')}`;

export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function firstExisting(dir, names) {
  for (const name of names) {
    const file = path.resolve(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Sibling specs (a.ts → a.spec.ts, a.test.tsx, __tests__/a.test.ts…) plus the configured spec map.
export function relatedSpecs(entries, { specSuffixes = [], specMap = {}, root = ROOT } = {}) {
  const specs = new Set();
  const isSpec = (rel) => specSuffixes.some((suffix) => rel.endsWith(suffix));
  for (const entry of entries) {
    if (entry.current === null) continue;
    const candidates = isSpec(entry.rel) ? [entry.rel] : [];
    const stem = entry.rel.replace(SOURCE_EXT, '');
    if (!isSpec(entry.rel)) {
      for (const suffix of specSuffixes) {
        candidates.push(`${stem}${suffix}`);
        candidates.push(
          toPosix(path.join(path.dirname(stem), '__tests__', `${path.basename(stem)}${suffix}`)),
        );
      }
    }
    for (const [pattern, list] of Object.entries(specMap)) {
      if (compile(pattern).test(entry.rel)) candidates.push(...list);
    }
    for (const spec of candidates) {
      if (isSpec(spec) && fs.existsSync(path.join(root, spec))) specs.add(spec);
    }
  }
  return [...specs];
}

export function changedSources(entries, dir, test = /\.(ts|tsx|mts|cts|js|jsx)$/) {
  return entries.filter(
    (entry) =>
      entry.current !== null &&
      test.test(entry.rel) &&
      !entry.rel.endsWith('.d.ts') &&
      inside(dir, entry.abs),
  );
}

export function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// `overlay` maps absolute paths to the content the check is to see there (overlay.mjs).
export function typescriptDiagnostics(ts, roots, tsconfig, overlay = null) {
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} };
  const parsed = tsconfig
    ? ts.getParsedCommandLineOfConfigFile(tsconfig, { noEmit: true }, host)
    : null;
  const options = { ...(parsed?.options ?? {}), noEmit: true };
  const program = ts.createProgram(
    roots,
    options,
    overlay?.size ? overlayHost(ts.createCompilerHost(options), overlay) : undefined,
    undefined,
    undefined,
    parsed?.projectReferences,
  );
  return roots.flatMap((file) => {
    const source = program.getSourceFile(file);
    return source
      ? [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
      : [];
  });
}

export function collectErrors(ts, diagnostics, reported) {
  const errors = diagnostics
    .filter(
      (d) =>
        d.category === ts.DiagnosticCategory.Error &&
        d.file &&
        reported.has(path.resolve(d.file.fileName)),
    )
    .map((d) => describeDiagnostic(ts, d));
  return [...new Set(errors)];
}

export function describeDiagnostic(ts, diagnostic) {
  let position = '';
  try {
    const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(
      diagnostic.start ?? 0,
    );
    position = `:${line + 1}:${character + 1}`;
  } catch {
    position = '';
  }
  // Angular encodes its NGxxxx codes as -99xxxx.
  const code =
    diagnostic.code < 0 ? `NG${String(-diagnostic.code).slice(2)}` : `TS${diagnostic.code}`;
  const message = firstLine(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  return `${toPosix(path.relative(ROOT, diagnostic.file.fileName))}${position} ${code} ${message}`;
}

// Build output lines that point into this session's files become findings; the rest is counted.
export function buildErrors(output, entries) {
  const mine = new Set(entries.map((entry) => entry.rel));
  const errors = [];
  let others = 0;
  for (const block of output
    .replace(/\\/g, '/')
    .split(/\n(?=\S*\s*\[ERROR\]|Error: |error TS|\[vite\]|✘)/)) {
    if (
      !/\[ERROR\]|^Error: |error TS\d+|✘ \[ERROR\]|\[vite\].*error|Could not resolve|failed to resolve/i.test(
        block,
      )
    )
      continue;
    const location = /((?:[\w.-]+\/)*src\/[^\s:()"']+):(\d+)(?::\d+)?/.exec(block);
    const title = block
      .split('\n')[0]
      .replace(/^\S*\s*\[ERROR\]\s*/, '')
      .trim();
    const rel =
      location &&
      [...mine].find(
        (candidate) => candidate === location[1] || candidate.endsWith(`/${location[1]}`),
      );
    if (rel) errors.push(`${rel}:${location[2]} ${title}`);
    else others++;
  }
  return { errors: [...new Set(errors)], others };
}

export function skipped(reason) {
  return { skipped: reason };
}
