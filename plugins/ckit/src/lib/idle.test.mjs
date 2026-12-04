// Run: node --test src/lib/idle.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { idleWatch } from './idle.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-idle-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function fixture(options = {}) {
  const state = { clock: Date.now(), connections: 0, ports: [3100], lookups: 0, counts: 0 };
  const watch = idleWatch({
    seconds: 60,
    pids: () => [1],
    now: () => state.clock,
    countEveryMs: 0,
    sockets: {
      listeningPorts: () => {
        state.lookups++;
        return state.ports;
      },
      connectionCount: () => {
        state.counts++;
        return state.connections;
      },
    },
    ...options,
  });
  return { state, watch, pass: (seconds) => (state.clock += seconds * 1000) };
}

describe('idleWatch', () => {
  test('a job is unused once nothing has been connected for the whole period', () => {
    const { state, watch, pass } = fixture();
    pass(10);
    assert.equal(watch.idleSeconds(), 10);
    assert.deepEqual(watch.ports(), [3100]);
    state.connections = 1;
    pass(40);
    assert.equal(watch.idleSeconds(), 0);
    state.connections = 0;
    pass(50);
    assert.equal(watch.expired(), false);
    pass(11);
    assert.equal(watch.expired(), true);
  });

  test('looks for the ports again only now and then', () => {
    const { state, watch, pass } = fixture();
    for (let i = 0; i < 20; i++) {
      pass(1);
      watch.idleSeconds();
    }
    assert.equal(state.lookups, 2);
  });

  test('where a count costs a process, connections are counted only every few seconds', () => {
    const { state, watch, pass } = fixture({ countEveryMs: 5000 });
    for (let i = 0; i < 12; i++) {
      pass(1);
      watch.idleSeconds();
    }
    assert.equal(state.counts, 3);
    state.connections = 1;
    pass(1);
    assert.equal(watch.idleSeconds(), 13);
    pass(3);
    assert.equal(watch.idleSeconds(), 0);
    state.connections = 0;
    pass(4);
    assert.equal(watch.idleSeconds(), 0);
    pass(1);
    assert.equal(watch.idleSeconds(), 1);
    assert.equal(state.counts, 5);
  });

  test('a job with no port is unused, unless it is one that may have none', () => {
    const plain = fixture();
    plain.state.ports = [];
    plain.pass(61);
    assert.equal(plain.watch.expired(), true);
    const browser = fixture({ needsPort: true });
    browser.state.ports = [];
    browser.pass(600);
    assert.equal(browser.watch.expired(), false);
  });

  test('a period of zero never expires', () => {
    const { watch, pass } = fixture({ seconds: 0 });
    pass(9999);
    assert.equal(watch.expired(), false);
  });

  test('a touched file counts as use', () => {
    const file = path.join(dir, 'used');
    const { state, watch, pass } = fixture({ file });
    pass(100);
    assert.equal(watch.idleSeconds(), 100);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, state.clock / 1000, state.clock / 1000);
    assert.equal(watch.idleSeconds(), 0);
    pass(30);
    assert.equal(watch.idleSeconds(), 30);
  });

  test('CPU time spent counts as use', () => {
    const cpuDir = path.join(dir, 'cgroup');
    fs.mkdirSync(cpuDir);
    const spend = (usec) => fs.writeFileSync(path.join(cpuDir, 'cpu.stat'), `usage_usec ${usec}\n`);
    spend(0);
    const { watch, pass } = fixture({ cpuDir });
    pass(1);
    assert.equal(watch.idleSeconds(), 1);
    spend(1_000_000);
    pass(2);
    assert.equal(watch.idleSeconds(), 0);
    spend(1_010_000);
    pass(10);
    assert.equal(watch.idleSeconds(), 10);
  });
});
