// Run: node --test src/verify/lint.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-lint-')));
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.config');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture"}');
fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
const { checkLint } = await import('./lint.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const entry = {
  rel: 'src/a.ts',
  abs: path.join(root, 'src', 'a.ts'),
  base: null,
  current: 'export const a = 1;\n',
  status: 'added',
  changed: new Set([1]),
};

describe('lint', () => {
  test('skips with a reason when eslint is not installed', () => {
    const result = checkLint([entry], {});
    assert.match(result.skipped, /eslint is not installed/);
  });

  test('skips when disabled or when nothing is lintable', () => {
    assert.match(checkLint([entry], { enabled: false }).skipped, /disabled/);
    assert.match(checkLint([], {}).skipped, /no lintable files/);
    assert.match(checkLint([{ ...entry, rel: 'README.md' }], {}).skipped, /no lintable files/);
  });
});
