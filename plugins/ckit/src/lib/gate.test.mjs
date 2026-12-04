// Run: node --test src/lib/gate.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { gated, gatedWait } from './gate.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-gate-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const moduleUrl = new URL('./gate.mjs', import.meta.url).href;
const backdate = (file, ms) => {
  const then = new Date(Date.now() - ms);
  fs.utimesSync(file, then, then);
};
// Starts `count` processes that run `code` at the same instant and collects what each prints.
const together = async (code, count, ...args) => {
  const at = Date.now() + 700;
  const runs = Array.from({ length: count }, () => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', code, String(at), ...args],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    return new Promise((resolve) => child.on('close', () => resolve(out.trim())));
  });
  return Promise.all(runs);
};

describe('gated', () => {
  test('runs the work and removes the gate', () => {
    const gate = path.join(base, 'a.gate');
    assert.equal(
      gated(gate, () => fs.existsSync(gate)),
      true,
    );
    assert.equal(fs.existsSync(gate), false);
  });

  test('answers false while another process holds the gate', () => {
    const gate = path.join(base, 'b.gate');
    fs.mkdirSync(gate);
    let ran = false;
    assert.equal(
      gated(gate, () => (ran = true)),
      false,
    );
    assert.equal(ran, false);
    assert.equal(fs.existsSync(gate), true);
  });

  test('clears a gate whose holder died, for the next try', () => {
    const gate = path.join(base, 'c.gate');
    fs.mkdirSync(gate);
    backdate(gate, 5000);
    assert.equal(
      gated(gate, () => 'ran'),
      false,
    );
    assert.equal(
      gated(gate, () => 'ran'),
      'ran',
    );
  });

  test('work that throws answers false and leaves no gate', () => {
    const gate = path.join(base, 'd.gate');
    const thrown = gated(gate, () => {
      throw new Error('boom');
    });
    assert.equal(thrown, false);
    assert.equal(fs.existsSync(gate), false);
  });

  test('runs unguarded where no gate can be made', () => {
    assert.equal(
      gated(path.join(base, 'missing', 'e.gate'), () => 'ran'),
      'ran',
    );
  });
});

describe('gatedWait', () => {
  test('returns the value of the work, also a false one', () => {
    const gate = path.join(base, 'f.gate');
    assert.deepEqual(
      gatedWait(gate, () => false),
      { value: false },
    );
    assert.equal(fs.existsSync(gate), false);
  });

  test('lets an error of the work through and still removes the gate', () => {
    const gate = path.join(base, 'g.gate');
    assert.throws(
      () =>
        gatedWait(gate, () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    assert.equal(fs.existsSync(gate), false);
  });

  test('gives up on a gate that stays busy', () => {
    const gate = path.join(base, 'h.gate');
    fs.mkdirSync(gate);
    assert.equal(
      gatedWait(gate, () => 'ran', { waitMs: 60 }),
      null,
    );
  });

  test('takes over a gate whose holder died', () => {
    const gate = path.join(base, 'i.gate');
    fs.mkdirSync(gate);
    backdate(gate, 5000);
    assert.deepEqual(
      gatedWait(gate, () => 'ran', { waitMs: 500 }),
      { value: 'ran' },
    );
  });

  test('lets one process at a time through', async () => {
    const dir = path.join(base, 'counter');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'n'), '0');
    // Read, wait, write back: without the gate two processes would write the same number.
    const code = `
      import fs from 'node:fs';
      const { gatedWait } = await import(${JSON.stringify(moduleUrl)});
      const [at, dir] = process.argv.slice(1);
      while (Date.now() < Number(at)) await new Promise((resolve) => setTimeout(resolve, 5));
      for (let i = 0; i < 20; i++)
        gatedWait(dir + '/gate', () => {
          const n = Number(fs.readFileSync(dir + '/n', 'utf8'));
          fs.writeFileSync(dir + '/n', String(n + 1));
        });
      console.log('done');`;
    const out = await together(code, 6, dir);
    assert.deepEqual(out, Array(6).fill('done'));
    assert.equal(fs.readFileSync(path.join(dir, 'n'), 'utf8'), '120');
  });
});
