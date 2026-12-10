// Run: node --test src/lib/checkouts.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { foreignServer, sameRepository } from './checkouts.mjs';
import { canSeeSockets } from './net.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-checkouts-')));
const hook = fileURLToPath(new URL('../../hooks/session-guard.mjs', import.meta.url));
after(() => fs.rmSync(base, { recursive: true, force: true }));

function checkout(name, origin) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  if (origin) spawnSync('git', ['-C', dir, 'config', 'remote.origin.url', origin]);
  return dir;
}

describe('sameRepository', () => {
  const read = (values) => (dir, args) => values[dir]?.[args[0]] ?? null;

  test('two clones of one remote, however the remote is written', () => {
    const urls = (a, b) => read({ a: { config: a }, b: { config: b } });
    const same = (a, b) => sameRepository('a', 'b', urls(a, b));
    assert.equal(same('git@example.com:team/app.git', 'https://example.com/team/app'), true);
    assert.equal(
      same('https://user@example.com/team/app.git/', 'https://example.com/Team/App'),
      true,
    );
    assert.equal(same('https://example.com/team/app', 'https://example.com/team/api'), false);
  });

  test('two worktrees of one repository that has no remote', () => {
    const store = (a, b) => read({ a: { 'rev-parse': a }, b: { 'rev-parse': b } });
    assert.equal(sameRepository('a', 'b', store('/r/.git', '/r/.git')), true);
    assert.equal(sameRepository('a', 'b', store('/r/.git', '/s/.git')), false);
    assert.equal(sameRepository('a', 'b', read({})), false);
  });
});

describe('foreignServer', () => {
  const top = (dir) =>
    ({ '/w/main/web': '/w/main', '/w/v2/web': '/w/v2', '/w/api': '/w/api' })[dir];
  const listener = (port) =>
    ({ 3100: { cwd: '/w/v2/web' }, 3200: { cwd: '/w/main/web' }, 4000: { cwd: '/w/api' } })[port];
  const find = (command) => foreignServer(command, { cwd: '/w/main/web', listener, top });

  test('a command without a local URL is not looked at', () => {
    assert.equal(find('ls -la && lsof -i :3100'), null);
    assert.equal(find('curl https://example.com:3100/'), null);
  });

  test('a port nobody listens on, or served from this checkout, passes', () => {
    assert.equal(find('curl http://localhost:3999/'), null);
    assert.equal(find('curl http://localhost:3200/'), null);
  });
});

const blind = canSeeSockets() ? false : 'needs /proc or lsof';
describe('foreignServer on real checkouts', { skip: blind }, () => {
  const origin = 'git@example.com:team/app.git';
  const mine = checkout('main', origin);
  const theirs = checkout('v2', 'https://example.com/team/app');
  const other = checkout('api', 'https://example.com/team/api');
  const servers = [];
  after(() => servers.forEach((server) => server.kill()));

  async function serveFrom(dir) {
    const script =
      "require('node:http').createServer((q, s) => s.end('ok')).listen(0, '127.0.0.1', function () { console.log(this.address().port); })";
    const server = spawn(process.execPath, ['-e', script], { cwd: dir });
    servers.push(server);
    return new Promise((resolve) => server.stdout.once('data', (chunk) => resolve(Number(chunk))));
  }

  test('names the other checkout of this repository that serves the port', async () => {
    const port = await serveFrom(theirs);
    assert.deepEqual(foreignServer(`curl -s http://localhost:${port}/health`, { cwd: mine }), {
      port,
      dir: theirs,
    });
    assert.equal(foreignServer(`curl -s http://localhost:${port}/`, { cwd: theirs }), null);
    assert.equal(foreignServer(`curl -s http://127.0.0.1:${port}/`, { cwd: other }), null);
    assert.equal(foreignServer(`curl -s http://localhost:${port}/`, { cwd: base }), null);
  });

  test('a command that only searches for or prints the URL is not a request', async () => {
    const port = await serveFrom(theirs);
    const at = (command) => foreignServer(command, { cwd: mine })?.port ?? null;
    assert.equal(at(`grep -rn "localhost:${port}" src`), null);
    assert.equal(at(`echo "see http://localhost:${port}/docs" >> notes.md`), null);
    assert.equal(at(`cat > notes.md <<'EOF'\nhttp://localhost:${port}/\nEOF`), null);
    assert.equal(at(`git log --grep "localhost:${port}" | head -5`), null);
    assert.equal(at(`grep -c ok <(curl -s http://localhost:${port}/)`), port);
    assert.equal(at(`echo "$(curl -s http://127.0.0.1:${port}/)"`), port);
    assert.equal(at(`BASE_URL=http://localhost:${port} npx playwright test`), port);
    assert.equal(at(`node - <<'EOF'\nfetch('http://localhost:${port}/')\nEOF`), port);
    assert.equal(at(`sleep 2 && ./scripts/smoke.sh http://localhost:${port}`), port);
    assert.equal(at(`curl "http://localhost:${port}/`), port);
  });

  test('a server of this checkout, or of another repository, passes', async () => {
    const [own, api] = [await serveFrom(mine), await serveFrom(other)];
    const command = `curl http://localhost:${own}/ && curl http://127.0.0.1:${api}/`;
    assert.equal(foreignServer(command, { cwd: mine }), null);
  });

  test('with the clones looked after, a line is at home in the checkout it stands in', async () => {
    const third = checkout('v3', origin);
    const [port, own, far] = [
      await serveFrom(theirs),
      await serveFrom(mine),
      await serveFrom(third),
    ];
    const at = (command, follow = true) => foreignServer(command, { cwd: mine, follow });
    const url = `http://localhost:${port}/`;
    assert.equal(at(`cd ${theirs} && curl -s ${url}`), null);
    assert.equal(at(`cd ../v2 && BASE_URL=${url} npx playwright test`), null);
    assert.equal(at(`cd ${theirs}; curl -s http://127.0.0.1:${own}/`), null);
    // Without the setting the line is judged from where the session started, as before.
    assert.deepEqual(at(`cd ${theirs} && curl -s ${url}`, false), { port, dir: theirs });
    // A line that stays where the session started, or goes back there, has no such server.
    assert.deepEqual(at(`curl -s ${url}`), { port, dir: theirs });
    assert.deepEqual(at(`cd ${theirs} && cd ${mine} && curl -s ${url}`), { port, dir: theirs });
    // The server of a third clone is nobody's own: the refusal names where the line stands.
    assert.deepEqual(at(`cd ${theirs} && curl -s http://localhost:${far}/`), {
      port: far,
      dir: third,
      from: theirs,
    });
  });

  test('the hook refuses the command, unless the policy allows it', async () => {
    const port = await serveFrom(theirs);
    const allowed = path.join(base, 'allow.json');
    fs.writeFileSync(allowed, JSON.stringify({ policy: { otherCheckoutPorts: 'allow' } }));
    const run = (command, extra = {}) =>
      spawnSync(process.execPath, [hook], {
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          session_id: 'cccccccc-0000-4000-8000-000000000003',
          tool_name: 'Bash',
          tool_input: { command },
          cwd: mine,
        }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_KIT_ROOT: mine,
          CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
          CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
          ...extra,
        },
      }).stdout;
    const refused = JSON.parse(run(`curl -s http://localhost:${port}/`)).hookSpecificOutput;
    assert.equal(refused.permissionDecision, 'deny');
    assert.match(
      refused.permissionDecisionReason,
      new RegExp(
        `^Blocked \\(other checkout\\): http://localhost:${port} is served from .*v2, another`,
      ),
    );
    assert.equal(run(`curl -s http://localhost:${port}/`, { CLAUDE_KIT_CONFIG: allowed }), '');
    assert.equal(run('curl -s https://example.com/'), '');
    assert.equal(run(`echo port ${port}`), '');
    // With the clones looked after, the line may use the server of the clone it stands in.
    const clones = path.join(base, 'clones.json');
    fs.writeFileSync(clones, JSON.stringify({ policy: { otherCheckouts: 'clones' } }));
    const followed = { CLAUDE_KIT_CONFIG: clones };
    assert.equal(run(`cd ${theirs} && curl -s http://localhost:${port}/`, followed), '');
    const still = JSON.parse(run(`curl -s http://localhost:${port}/`, followed)).hookSpecificOutput;
    assert.match(still.permissionDecisionReason, /does not show the code of this directory\./);
  });
});
