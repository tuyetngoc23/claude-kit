// Helpers for running a project's own tools (prettier, eslint, ng…) from the package that owns a file.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, toPosix } from './root.mjs';

export { ROOT, toPosix };

const LOCKFILES = {
  'pnpm-lock.yaml': 'pnpm',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'yarn.lock': 'yarn',
  'package-lock.json': 'npm',
};

// pnpm records itself in node_modules; otherwise the lockfile in `dir` names the package manager.
export function packageManagerOf(dir = ROOT) {
  let marker = '';
  try {
    marker = fs.readFileSync(path.join(dir, 'node_modules', '.modules.yaml'), 'utf8');
  } catch {
    marker = '';
  }
  return (
    marker.match(/^packageManager:\s*(\S+)/m)?.[1] ??
    Object.entries(LOCKFILES).find(([file]) => fs.existsSync(path.join(dir, file)))?.[1] ??
    'none'
  );
}

export const requireFrom = (dir) => createRequire(path.join(dir, 'package.json'));
export const projectRequire = requireFrom(ROOT);
export const ngCli = (dir = ROOT) =>
  path.join(dir, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
export const binPath = (dir, name) => path.join(dir, 'node_modules', '.bin', name);

export const firstLine = (text) =>
  String(text)
    .split('\n')
    .find((line) => line.trim())
    ?.trim() ?? '';
export const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

export function resolveFrom(dir, specifier) {
  try {
    return requireFrom(dir).resolve(specifier);
  } catch {
    return null;
  }
}

export async function importFrom(dir, specifier) {
  const module = await import(pathToFileURL(requireFrom(dir).resolve(specifier)).href);
  return module.default ?? module;
}

export async function importFromProject(specifier, dir = ROOT) {
  return importFrom(dir, specifier);
}
