// Finds the TypeScript to check types and read declarations with: the project's, then one named by
// CLAUDE_KIT_TYPESCRIPT, then ckit's development copy, then a global one. ckit ships none.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './root.mjs';

const looked = new Map();
const OWN = new Set(['project', 'root']);
let globalRoot;

function requireFrom(dir) {
  return createRequire(path.join(dir, 'package.json'));
}

function tryLoad(dir, source) {
  if (!dir) return null;
  try {
    const module = requireFrom(dir)('typescript');
    return { module, source, dir, version: module.version };
  } catch {
    return null;
  }
}

function npmGlobalRoot() {
  if (globalRoot === undefined) {
    const run = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000 });
    globalRoot = run.status === 0 ? String(run.stdout).trim() || null : null;
  }
  return globalRoot;
}

// TypeScript 7 exports only its version under this name: no parser and no compiler to call.
const callable = (copy) => typeof copy.module.createSourceFile === 'function';

// `copy` is the first one that can be called; `own` is the version of the project's when it cannot.
// CLAUDE_KIT_TYPESCRIPT=off uses none: reuse falls back to its built-in reader.
export function lookupTypescript({ dir = ROOT, env = process.env } = {}) {
  if (env.CLAUDE_KIT_TYPESCRIPT === 'off') return { copy: null, own: null, off: true };
  if (looked.has(dir)) return looked.get(dir);
  const pluginDir = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const candidates = [
    () => tryLoad(dir, 'project'),
    () => (dir !== ROOT ? tryLoad(ROOT, 'root') : null),
    () => tryLoad(env.CLAUDE_KIT_TYPESCRIPT, 'env'),
    () => tryLoad(pluginDir, 'plugin'),
    () => tryLoad(npmGlobalRoot() && path.dirname(npmGlobalRoot()), 'global'),
  ];
  const result = { copy: null, own: null };
  for (const candidate of candidates) {
    const copy = candidate();
    if (!copy) continue;
    if (callable(copy)) {
      result.copy = copy;
      break;
    }
    if (OWN.has(copy.source)) result.own ??= String(copy.version ?? 'of an unknown version');
  }
  looked.set(dir, result);
  return result;
}

export function loadTypescript(options = {}) {
  return lookupTypescript(options).copy?.module ?? null;
}

// The type-check takes the project's own compiler: another version would report other errors.
export function compilerFor(dir) {
  const { copy, own, off } = lookupTypescript({ dir });
  if (off) return { reason: 'TypeScript is off (CLAUDE_KIT_TYPESCRIPT=off)' };
  if (own)
    return {
      reason: `the project's TypeScript ${own} has no API ckit can call; check types with its own tsc`,
    };
  return copy ? { found: copy } : { reason: 'typescript not found' };
}

export function scriptKindFor(fileName, ts) {
  switch (path.extname(fileName).toLowerCase()) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    case '.json':
      return ts.ScriptKind.JSON;
    default:
      return ts.ScriptKind.TS;
  }
}
