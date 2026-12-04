// Run: node --test test/version.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isVersion, pluginVersion } from '../src/lib/version.mjs';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
const marketplace = JSON.parse(read('../../../.claude-plugin/marketplace.json'));
const version = pluginVersion();

describe('version', () => {
  test('every file that carries the version agrees with plugin.json', () => {
    assert.ok(isVersion(version), `plugin.json version "${version}" is not x.y.z`);
    const copies = {
      'package.json': JSON.parse(read('../package.json')).version,
      'marketplace.json metadata': marketplace.metadata.version,
    };
    for (const [where, copy] of Object.entries(copies))
      assert.equal(copy, version, `${where} (npm run release keeps them together)`);
  });

  // Claude Code reads plugin.json first, so a second number here could only disagree with it.
  test('the marketplace entry leaves the version to plugin.json', () => {
    for (const plugin of marketplace.plugins)
      assert.equal(Object.hasOwn(plugin, 'version'), false, plugin.name);
  });

  test('the changelog has a dated section for this version', () => {
    const heading = new RegExp(
      `^## \\[${version.replaceAll('.', '\\.')}\\] - \\d{4}-\\d\\d-\\d\\d$`,
      'm',
    );
    assert.match(read('../CHANGELOG.md'), heading);
  });

  test('ckit --version prints it', () => {
    const bin = fileURLToPath(new URL('../bin/ckit', import.meta.url));
    const run = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
    assert.equal(run.stdout, `ckit ${version}\n`);
  });
});
