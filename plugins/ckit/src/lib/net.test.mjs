// Run: node --test src/lib/net.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import * as sockets from './net.mjs';

// A directory name with accented letters, kept as bytes so that this file stays plain ASCII.
const ACCENTED = Buffer.from('74c3a069206c69e1bb8775', 'hex').toString();

const TAIL = '00000000:00000000 00:00000000 00000000  1000        0';
const V4 = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  `   0: 0100007F:0C1C 00000000:0000 0A ${TAIL} 111 1 0000000000000000 100 0 0 10 0`,
  `   1: 0100007F:0C1C 0100007F:9D94 01 ${TAIL} 112 1 0000000000000000 20 4 30 10 -1`,
  `   2: 0100007F:9D94 0100007F:0C1C 01 ${TAIL} 113 1 0000000000000000 20 4 30 10 -1`,
  `   3: 0F02000A:C350 22D8B85D:0C1C 01 ${TAIL} 114 1 0000000000000000 20 4 30 10 -1`,
  `   4: 0100007F:0C1C 0100007F:9D95 06 ${TAIL} 0 3 0000000000000000`,
].join('\n');
const ANY6 = '00000000000000000000000000000000';
const LOOP6 = '00000000000000000000000001000000';
const MAPPED = '0000000000000000FFFF00000100007F';
const V6 = [
  '  sl  local_address                         remote_address                        st tx_queue',
  `   0: ${ANY6}:0BB8 ${ANY6}:0000 0A ${TAIL} 211 1 0000000000000000 100 0 0 10 0`,
  `   1: ${MAPPED}:0BB8 ${MAPPED}:D431 01 ${TAIL} 212 1 0000000000000000 20 4 30 10 -1`,
  `   2: ${LOOP6}:D432 ${LOOP6}:0BB8 01 ${TAIL} 213 1 0000000000000000 20 4 30 10 -1`,
].join('\n');
const rows = [...sockets.parseProcNet(V4), ...sockets.parseProcNet(V6)];

describe('net', () => {
  test('parses the kernel socket tables', () => {
    assert.equal(rows.length, 8);
    assert.deepEqual(rows[0], {
      localPort: 3100,
      remotePort: 0,
      remoteLoopback: false,
      state: 0x0a,
      inode: '111',
    });
    assert.deepEqual(
      rows.map((row) => row.remoteLoopback),
      [false, true, true, false, true, false, true, true],
    );
    assert.deepEqual(sockets.parseProcNet('garbage\n\n'), []);
  });

  test('counts connections at either end, a lingering one included, and no listener', () => {
    assert.equal(sockets.connectionCount([3100], rows), 3);
    assert.equal(sockets.connectionCount([3000], rows), 2);
    assert.equal(sockets.connectionCount([3100, 3000], rows), 5);
    assert.equal(sockets.connectionCount([4000], rows), 0);
    assert.equal(sockets.connectionCount([], rows), 0);
  });

  test('knows which ports are taken', () => {
    assert.equal(sockets.isListening(3100, rows), true);
    assert.equal(sockets.isListening(3000, rows), true);
    assert.equal(sockets.isListening(40340, rows), false);
    assert.equal(sockets.freePortAfter(3100, rows), 3101);
    assert.equal(sockets.freePortAfter(2999, rows), 3001);
    assert.equal(sockets.freePortAfter(65535, rows), null);
  });

  test('reads the port a dev server command asks for', () => {
    const port = sockets.portFromCommand;
    assert.equal(port('npx next dev --webpack -p 3100'), 3100);
    assert.equal(port('ng serve --port=4201 --open'), 4201);
    assert.equal(port('vite --port 5174'), 5174);
    assert.equal(port('cd app && PORT=5000 npm start'), 5000);
    assert.equal(port('vite'), null);
    assert.equal(port('mkdir -p out && vite'), null);
    assert.equal(port('next dev -p 70000'), null);
    assert.equal(port(undefined), null);
  });

  test('finds the local ports a command talks to', () => {
    assert.deepEqual(
      sockets.localPorts(
        'curl -s http://localhost:3100/a && curl 127.0.0.1:9333/json; node x.mjs http://[::1]:5173 localhost:3100',
      ),
      [3100, 9333, 5173],
    );
    assert.deepEqual(sockets.localPorts('echo localhost; curl https://example.com:8443/'), []);
  });

  test('reads lsof field output', () => {
    assert.deepEqual(sockets.parseLsof('p123\nfcwd\nn/srv/app\n'), {
      pids: [123],
      names: ['/srv/app'],
    });
    assert.deepEqual(sockets.parseLsof(''), { pids: [], names: [] });
  });

  test('puts back the bytes lsof escapes in a name', () => {
    const escaped = String.raw`n/srv/t\xc3\xa0i li\xe1\xbb\x87u/a\\b\tc`;
    assert.deepEqual(sockets.parseLsof(`p7\n${escaped}\n`).names, [`/srv/${ACCENTED}/a\\b\tc`]);
    assert.deepEqual(sockets.parseLsof(`n/srv/${ACCENTED}\nn*:3100\n`).names, [
      `/srv/${ACCENTED}`,
      '*:3100',
    ]);
  });

  test(
    'reads a working directory with accented letters whatever the locale',
    { skip: sockets.hasProcNet() || !sockets.canSeeSockets() ? 'only where lsof is asked' : false },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ckit-${ACCENTED}-`));
      const child = spawn('sleep', ['20'], { cwd: dir, stdio: 'ignore' });
      const locale = process.env.LC_ALL;
      process.env.LC_ALL = 'C';
      try {
        await new Promise((resolve) => child.on('spawn', resolve));
        assert.equal(sockets.cwdOf(child.pid)?.normalize(), fs.realpathSync(dir).normalize());
      } finally {
        if (locale === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = locale;
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test(
    'finds a live listener, its process and its clients',
    { skip: !sockets.canSeeSockets() },
    async () => {
      const server = net.createServer((socket) => socket.resume());
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        const listener = sockets.listenerOf(port);
        assert.equal(listener.pid, process.pid);
        assert.equal(listener.cwd, fs.realpathSync(process.cwd()));
        assert.ok(sockets.listeningPorts([process.pid]).includes(port));
        assert.deepEqual(sockets.listeningPorts([]), []);
        assert.equal(sockets.isListening(port), true);
        assert.ok(sockets.freePortAfter(port - 1) > port);
        assert.equal(sockets.connectionCount([port]), 0);
        const client = net.connect(port, '127.0.0.1');
        await new Promise((resolve) => client.on('connect', resolve));
        assert.ok(sockets.connectionCount([port]) >= 1);
        client.destroy();
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      assert.equal(sockets.listenerOf(port), null);
    },
  );
});
