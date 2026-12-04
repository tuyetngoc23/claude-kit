// Next.js apps: type-check and related tests come from the vite adapter; the build is `next build`.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../../lib/config.mjs';
import { resolveFrom } from '../../lib/project.mjs';
import { packageJson, readJson, ROOT, toPosix } from '../../lib/root.mjs';
import { describeCommand, firstExisting, runShell, skipped, spawnTool } from './shared.mjs';
import { findBin, vite } from './vite.mjs';

// Before this major `next dev` and `next build` share one .next directory.
const SEPARATE_DEV_OUTPUT_MAJOR = 16;
const LOCALE_DIRS = ['public/locales', 'src/locales', 'locales', 'src/messages', 'messages'];
const FEATURE_DIRS = ['src/features', 'features'];

export const next = {
  ...vite,
  name: 'next',
  detect: (deps) => Boolean(deps.next),
  defaults: (dir) => {
    const base = vite.defaults(dir);
    const hasSrc = fs.existsSync(path.join(dir, 'src'));
    const locales = firstExisting(dir, LOCALE_DIRS);
    const feature = firstExisting(dir, FEATURE_DIRS);
    const localeDir = locales && toPosix(path.relative(dir, locales));
    return {
      ...base,
      src: {
        include: [hasSrc ? '**/src/**/*.{ts,tsx,js,jsx}' : '**/*.{ts,tsx,js,jsx}'],
        exclude: [
          ...DEFAULTS.src.exclude,
          '**/.next/**',
          '**/out/**',
          '**/public/**',
          '**/*.config.*',
        ],
      },
      reuse: {
        ...base.reuse,
        roots: [fromRoot(hasSrc ? path.join(dir, 'src') : dir)],
        featureRoot: feature ? fromRoot(feature) : null,
        fileRoles: {
          ...base.reuse.fileRoles,
          page: '(^|/)pages/.+\\.(tsx|jsx)$|(^|/)page\\.(tsx|jsx)$|Page\\.(tsx|jsx)$',
          route: '(^|/)routes?/|(^|/)route\\.(ts|js)$',
        },
      },
      i18n: {
        files: localeDir ? [`${localeDir}/{lang}/{ns}.json`, `${localeDir}/{lang}.json`] : [],
      },
      map: { keyPackages: ['next', ...base.map.keyPackages, 'next-auth', 'eslint-config-next'] },
      policy: { protectedDirs: ['.next'] },
    };
  },

  build({ entries, dir, config, dryRun }) {
    const setting = config.build.command;
    if (setting === null || setting === false) return skipped('build disabled (build.command)');
    const custom = typeof setting === 'string' && setting !== 'auto' ? setting : null;
    let args = [];
    let bin = null;
    if (!custom) {
      bin = findBin(dir, 'next', path.join('dist', 'bin', 'next'));
      if (!bin) return skipped('next is not installed (set build.command)');
      const major = nextMajor(dir);
      if (!(major >= SEPARATE_DEV_OUTPUT_MAJOR))
        return skipped(
          `next ${major ?? '?'} builds into the .next a dev server uses; set build.command to opt in`,
        );
      args = ['build', ...scriptFlags(dir)];
    }
    if (dryRun) return { commands: [describeCommand(dir, custom ? [custom] : ['next', ...args])] };
    const run = custom
      ? runShell(custom, dir)
      : spawnTool([process.execPath, bin, ...args], { cwd: dir });
    const { errors, others } = nextBuildErrors(run.output, entries, dir);
    return { ok: run.status === 0, errors, others, failure: run.error ?? undefined };
  },
};

const fromRoot = (target) => toPosix(path.relative(ROOT, target)) || '.';

function nextMajor(dir) {
  for (const base of new Set([dir, ROOT])) {
    const meta = resolveFrom(base, 'next/package.json');
    const major = meta ? Number.parseInt(readJson(meta)?.version ?? '', 10) : Number.NaN;
    if (Number.isInteger(major)) return major;
  }
  return null;
}

// The package's own build script carries the flags it needs, e.g. `next build --webpack`.
function scriptFlags(dir) {
  const found = /\bnext\s+build\b([^&|;]*)/.exec(packageJson(dir).scripts?.build ?? '');
  return found ? found[1].trim().split(/\s+/).filter(Boolean) : [];
}

// Next prints `./path/file.tsx:12:5` (or just the path) and the message on the following line.
export function nextBuildErrors(output, entries, dir) {
  const prefix = toPosix(path.relative(ROOT, dir));
  const mine = new Set(entries.map((entry) => entry.rel));
  const lines = output.replace(/\\/g, '/').split('\n');
  const errors = [];
  let others = 0;
  for (let i = 0; i < lines.length; i++) {
    const found = /^\.\/([^\s:]+)(?::(\d+):\d+)?$/.exec(lines[i].trim());
    if (!found) continue;
    const message =
      lines
        .slice(i + 1)
        .find((line) => line.trim())
        ?.trim() ?? '';
    if (!/error|not found|failed|cannot|can't/i.test(message)) continue;
    const rel = prefix ? `${prefix}/${found[1]}` : found[1];
    if (mine.has(rel)) errors.push(`${rel}${found[2] ? `:${found[2]}` : ''} ${message}`);
    else others++;
  }
  return { errors: [...new Set(errors)], others };
}
