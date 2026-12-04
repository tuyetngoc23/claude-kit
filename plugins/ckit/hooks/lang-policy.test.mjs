// Run: node --test hooks/lang-policy.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lang-policy-')));
const configDir = path.join(root, 'config');
const hook = fileURLToPath(new URL('./lang-policy.mjs', import.meta.url));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (payload, extraEnv = {}) =>
  spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_KIT_ROOT: root, CLAUDE_KIT_CONFIG_DIR: configDir, ...extraEnv },
    encoding: 'utf8',
  }).stdout;

test('SessionStart prints the bundled policy', () => {
  const out = run({ hook_event_name: 'SessionStart', session_id: 'abcd-1234-efgh' });
  assert.match(out, /^Language policy \(ckit\):/);
  assert.match(out, /Vietnamese/);
});

test('SubagentStart returns it as additional context for every agent', () => {
  const out = run({ hook_event_name: 'SubagentStart', agent_type: 'general-purpose' });
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /Language policy/);
});

test('CLAUDE_KIT_LANG_POLICY=off and other events stay silent', () => {
  assert.equal(run({ hook_event_name: 'SessionStart' }, { CLAUDE_KIT_LANG_POLICY: 'off' }), '');
  assert.equal(run({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), '');
});

test('a user file in the config dir replaces the bundled text', () => {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'lang-policy.md'), 'Custom policy text\n');
  assert.equal(run({ hook_event_name: 'SessionStart' }), 'Custom policy text\n');
});
