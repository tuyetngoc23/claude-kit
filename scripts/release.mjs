#!/usr/bin/env node
// Bumps the ckit version in every file that carries it and dates the changelog; git stays with the
// maintainer. From the repository root: npm run release -- <patch|minor|major|x.y.z> [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, isVersion } from '../plugins/ckit/src/lib/version.mjs';

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), '..');
const PLUGIN = 'plugins/ckit';
const CHANGELOG = `${PLUGIN}/CHANGELOG.md`;
// Each file with the version fields it has to hold afterwards; plugin.json is first, as the source.
const VERSION_FILES = [
  [`${PLUGIN}/.claude-plugin/plugin.json`, (json) => [json.version]],
  [`${PLUGIN}/package.json`, (json) => [json.version]],
  ['.claude-plugin/marketplace.json', (json) => [json.metadata?.version]],
];
const USAGE = 'usage: npm run release -- <patch|minor|major|x.y.z> [--dry-run]\n';

export function nextVersion(current, bump) {
  if (!isVersion(current)) throw new Error(`the current version "${current}" is not x.y.z`);
  const [major, minor, patch] = current.split('.').map(Number);
  const steps = new Map([
    ['major', `${major + 1}.0.0`],
    ['minor', `${major}.${minor + 1}.0`],
    ['patch', `${major}.${minor}.${patch + 1}`],
  ]);
  const next = steps.get(bump) ?? bump;
  if (!isVersion(next))
    throw new Error(`"${bump}" is not patch, minor, major or a version like 1.2.3`);
  if (compareVersions(next, current) <= 0)
    throw new Error(`${next} is not above the current ${current}`);
  return next;
}

// Replaces text instead of writing the parsed JSON back, which would undo Prettier's layout.
export function setVersion(text, from, to, count = 1) {
  const field = `"version": "${from}"`;
  let done = 0;
  const result = text.replaceAll(field, (match) => (done++ < count ? `"version": "${to}"` : match));
  if (done < count) throw new Error(`expected ${count} × ${field}, found ${done}`);
  return result;
}

export function rollChangelog(text, version, date) {
  const heading = /^## \[Unreleased\][^\n]*\n/m.exec(text);
  if (!heading) throw new Error('no "## [Unreleased]" section');
  const start = heading.index + heading[0].length;
  const next = /^## \[/m.exec(text.slice(start));
  const end = next ? start + next.index : text.length;
  const body = text.slice(start, end).trim();
  if (!body) throw new Error('nothing under "## [Unreleased]": say what changed first');
  if (text.includes(`## [${version}]`))
    throw new Error(`there is already a section for ${version}`);
  const older = text.slice(end);
  const section = `\n## [${version}] - ${date}\n\n${body}\n`;
  return text.slice(0, start) + section + (older ? `\n${older}` : '');
}

// Everything is worked out before the first write, so a refused release leaves no file half-bumped.
export function plan(bump, { repo = REPO, date = today() } = {}) {
  const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');
  const from = JSON.parse(read(VERSION_FILES[0][0])).version;
  const to = nextVersion(from, bump);
  const within = (file, work) => {
    try {
      return [file, work(read(file))];
    } catch (error) {
      throw new Error(`${file}: ${error.message}`);
    }
  };
  const writes = VERSION_FILES.map(([file, fields]) =>
    within(file, (before) => {
      const text = setVersion(before, from, to, fields(JSON.parse(before)).length);
      if (fields(JSON.parse(text)).some((value) => value !== to))
        throw new Error(`a version field is not ${from}, so it would not become ${to}`);
      return text;
    }),
  );
  writes.push(within(CHANGELOG, (before) => rollChangelog(before, to, date)));
  return { from, to, writes };
}

function today() {
  const now = new Date();
  const pad = (part) => String(part).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const toStdout = (text) => process.stdout.write(text);
const toStderr = (text) => process.stderr.write(text);

export function main(argv, { repo = REPO, say = toStdout, warn = toStderr } = {}) {
  const dryRun = argv.includes('--dry-run');
  const [bump, ...extra] = argv.filter((arg) => arg !== '--dry-run');
  if (!bump || bump.startsWith('-') || extra.length) {
    warn(USAGE);
    return 2;
  }
  let release;
  try {
    release = plan(bump, { repo });
    if (!dryRun)
      for (const [file, text] of release.writes) fs.writeFileSync(path.join(repo, file), text);
  } catch (error) {
    warn(`release: ${error.message}\n`);
    return 1;
  }
  const { from, to, writes } = release;
  const lines = [
    `ckit ${from} → ${to}${dryRun ? ' (dry run: nothing written)' : ''}`,
    ...writes.map(([file]) => `  ${file}`),
  ];
  if (!dryRun)
    lines.push(
      'Next, from the repository root:',
      '  npm test && npm run format:check',
      '  claude plugin validate --strict plugins/ckit && claude plugin validate --strict .',
      `  commit and push "Release ${to}", then tag it: claude plugin tag plugins/ckit --push`,
    );
  say(`${lines.join('\n')}\n`);
  return 0;
}

if (process.argv[1] && SELF === fs.realpathSync(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
