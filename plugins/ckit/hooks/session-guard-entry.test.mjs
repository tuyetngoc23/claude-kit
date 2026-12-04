// Run: node --test hooks/session-guard-entry.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canPrompt } from '../src/lib/install-rules.mjs';

const entry = fileURLToPath(new URL('./session-guard.mjs', import.meta.url));
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-entry-')));
const HANDLER = 'hooks/session-guard-handler.mjs';
after(() => fs.rmSync(base, { recursive: true, force: true }));

// A copy of the entry beside a handler written for the test, so the real guard is never loaded.
function guard(name, files) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  fs.copyFileSync(entry, path.join(dir, 'hooks/session-guard.mjs'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return (payload = {}) => {
    const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      ...payload,
    };
    const result = spawnSync(process.execPath, [path.join(dir, 'hooks/session-guard.mjs')], {
      input: JSON.stringify(input),
      encoding: 'utf8',
    });
    const answer = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : {};
    return { status: result.status, stderr: result.stderr, ...answer };
  };
}

describe('session guard entry', () => {
  const unparsable = guard('unparsable', { [HANDLER]: 'export const run = ;\n' });

  test('hands the event to a guard that loads', () => {
    const echo =
      'export const run = (input) =>\n  process.stdout.write(JSON.stringify({ hookSpecificOutput: { seen: input.tool_input } }));\n';
    const answer = guard('healthy', { [HANDLER]: echo })();
    assert.equal(answer.status, 0);
    assert.deepEqual(answer.seen, { command: 'ls' });
  });

  test('a guard that does not parse asks before a shell command and names the file', () => {
    const answer = unparsable();
    assert.equal(answer.status, 0);
    assert.equal(answer.hookEventName, 'PreToolUse');
    assert.equal(answer.permissionDecision, 'ask');
    assert.match(
      answer.permissionDecisionReason,
      /^session-guard could not run \(SyntaxError: .+ at .+session-guard-handler\.mjs:1\), so this command was not checked .+ Approve it only if you would run it yourself\.$/,
    );
  });

  test('a broken module behind the guard is the one that is named', () => {
    const answer = guard('behind', {
      [HANDLER]: "import '../src/lib/half-saved.mjs';\nexport const run = () => {};\n",
      'src/lib/half-saved.mjs': 'export const rules = [;\n',
    })();
    assert.equal(answer.permissionDecision, 'ask');
    assert.match(answer.permissionDecisionReason, /at .+src\/lib\/half-saved\.mjs:1\)/);
  });

  test('a guard that is missing, or that throws while it runs, asks as well', () => {
    const missing = guard('missing', {})();
    assert.equal(missing.permissionDecision, 'ask');
    assert.match(missing.permissionDecisionReason, /Cannot find module/);
    const thrower = "export const run = () => {\n  throw new TypeError('boom');\n};\n";
    const thrown = guard('throws', { [HANDLER]: thrower })();
    assert.equal(thrown.permissionDecision, 'ask');
    assert.match(
      thrown.permissionDecisionReason,
      /\(TypeError: boom at .+session-guard-handler\.mjs:2\)/,
    );
  });

  test('where nobody can be asked the command is refused', () => {
    const modes = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
    for (const mode of [undefined, ...modes]) {
      const { permissionDecision } = unparsable({ permission_mode: mode });
      assert.equal(permissionDecision, canPrompt(mode) ? 'ask' : 'deny', String(mode));
    }
    assert.match(
      unparsable({ permission_mode: 'dontAsk' }).permissionDecisionReason,
      /Nobody can be asked in this permission mode, so it is refused/,
    );
    const inline = unparsable({ hook_event_name: 'PreSkillShellCommand' });
    assert.equal(inline.hookEventName, 'PreSkillShellCommand');
    assert.equal(inline.permissionDecision, 'deny');
    assert.match(
      inline.permissionDecisionReason,
      /run it with the Bash tool, which asks the user\.$/,
    );
  });

  test('every other event keeps the plain hook error', () => {
    const others = [
      { hook_event_name: 'SessionStart', tool_name: undefined },
      { hook_event_name: 'PostToolUse' },
      { tool_name: 'Edit' },
    ];
    for (const payload of others) {
      const answer = unparsable(payload);
      assert.equal(answer.status, 1, JSON.stringify(payload));
      assert.equal(answer.permissionDecision, undefined);
      assert.match(answer.stderr, /SyntaxError/);
    }
  });
});
