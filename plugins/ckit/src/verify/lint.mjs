import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { binPath, firstLine, resolveFrom, stripAnsi } from '../lib/project.mjs';
import { packageJson, ROOT } from '../lib/root.mjs';
import { groupByPackage, label } from './format.mjs';

const CONFIG_FILES = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
  '.eslintrc.yaml',
  '.eslintrc.yml',
];
const LINTABLE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte)$/;
const TIMEOUT_MS = 5 * 60_000;

// ESLint runs per package with that package's own binary and config; errors on changed lines fail.
export function checkLint(entries, { enabled = 'auto', dryRun = false } = {}) {
  if (enabled === false) return { skipped: 'disabled (lint.enabled)' };
  const groups = groupByPackage(
    entries.filter((entry) => entry.current !== null && LINTABLE.test(entry.rel)),
  );
  if (!groups.size) return { skipped: 'no lintable files' };
  const result = { introduced: [], preExisting: [], errors: [], skips: [], commands: [] };
  for (const [dir, group] of groups) {
    const eslint = findEslint(dir);
    if (!eslint) {
      result.skips.push(`${label(dir)}: eslint is not installed`);
      continue;
    }
    if (!hasConfig(dir)) {
      result.skips.push(`${label(dir)}: no eslint config`);
      continue;
    }
    const files = group.map((entry) => path.relative(dir, entry.abs));
    result.commands.push(
      `${label(dir)}$ eslint --format json --no-error-on-unmatched-pattern ${files.join(' ')}`,
    );
    if (dryRun) continue;
    const run = spawnSync(
      process.execPath,
      [eslint, '--format', 'json', '--no-error-on-unmatched-pattern', ...files],
      {
        cwd: dir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: TIMEOUT_MS,
        env: { ...process.env, CI: '1', FORCE_COLOR: '0' },
      },
    );
    let report;
    try {
      report = JSON.parse(run.stdout);
    } catch {
      const text = stripAnsi(`${run.stderr ?? ''}\n${run.stdout ?? ''}`).trim();
      result.errors.push(`${label(dir)}: ${firstLine(text) || `eslint exited ${run.status}`}`);
      continue;
    }
    const byAbs = new Map(group.map((entry) => [path.resolve(entry.abs), entry]));
    for (const file of report) {
      const entry = byAbs.get(path.resolve(file.filePath));
      if (!entry) continue;
      for (const message of file.messages) {
        if (message.severity !== 2) continue;
        const text = `${entry.rel}:${message.line ?? 0} ${message.ruleId ?? 'error'} ${message.message}`;
        if (message.line == null || entry.changed.has(message.line)) result.introduced.push(text);
        else result.preExisting.push(text);
      }
    }
  }
  if (!result.commands.length) return { skipped: result.skips.join('; ') };
  return result;
}

function findEslint(dir) {
  for (const base of new Set([dir, ROOT])) {
    const meta = resolveFrom(base, 'eslint/package.json');
    if (meta) return path.join(path.dirname(meta), 'bin', 'eslint.js');
    const bin = binPath(base, 'eslint');
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

// A config in the package wins; otherwise one at the repo root covers the package too.
function hasConfig(dir) {
  for (const base of new Set([dir, ROOT])) {
    if (CONFIG_FILES.some((name) => fs.existsSync(path.join(base, name)))) return true;
    if (packageJson(base).eslintConfig) return true;
  }
  return false;
}
