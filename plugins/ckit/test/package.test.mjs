// Run: node --test test/package.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const inPlugin = (name) => new URL(`../${name}`, import.meta.url);

// Claude Code runs `npm ci`, dev dependencies included, in a plugin folder that has a lockfile, and
// installs again on update when package.json lists dependencies. ckit is to install nothing.
test('the plugin lists no npm packages and ships no lockfile', () => {
  const manifest = JSON.parse(fs.readFileSync(inPlugin('package.json'), 'utf8'));
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundleDependencies',
    'workspaces',
  ])
    assert.equal(manifest[field], undefined, field);
  for (const lockfile of [
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'bun.lockb',
  ])
    assert.equal(fs.existsSync(inPlugin(lockfile)), false, lockfile);
});
