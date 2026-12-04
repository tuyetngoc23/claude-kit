// Run: node --test hooks/subagent-context.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-context-')));
const hook = fileURLToPath(new URL('./subagent-context.mjs', import.meta.url));
const configDir = path.join(root, 'config');
fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Shared rules\n');
fs.writeFileSync(path.join(root, 'CLAUDE.local.md'), '- Personal preference\n');

after(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (payload, raw) =>
  spawnSync(process.execPath, [hook], {
    input: raw ?? JSON.stringify(payload),
    env: {
      ...process.env,
      CLAUDE_KIT_ROOT: root,
      CLAUDE_KIT_CONFIG_DIR: configDir,
      CLAUDE_KIT_STATE_DIR: path.join(root, 'state'),
    },
    encoding: 'utf8',
  });
const start = (agentType) =>
  run({ hook_event_name: 'SubagentStart', session_id: 'test-session-0001', agent_type: agentType });

test('Explore and Plan get AGENTS.md and CLAUDE.local.md', () => {
  for (const agentType of ['Explore', 'Plan']) {
    const { hookSpecificOutput } = JSON.parse(start(agentType).stdout);
    assert.equal(hookSpecificOutput.hookEventName, 'SubagentStart');
    assert.match(hookSpecificOutput.additionalContext, /Contents of AGENTS\.md[^]*# Shared rules/);
    assert.match(
      hookSpecificOutput.additionalContext,
      /Contents of CLAUDE\.local\.md[^]*Personal preference/,
    );
  }
});

test('other agents and Copilot-style payloads get nothing', () => {
  assert.equal(start('general-purpose').stdout, '');
  assert.equal(run({ hookEventName: 'subagentStart', agentName: 'Explore' }).stdout, '');
});

test('invalid input exits quietly', () => {
  const result = run(null, 'not json');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});

test('oversized context becomes a pointer', () => {
  fs.writeFileSync(path.join(root, 'AGENTS.md'), `# Shared rules\n${'x'.repeat(10_000)}\n`);
  const { hookSpecificOutput } = JSON.parse(start('Explore').stdout);
  assert.match(hookSpecificOutput.additionalContext, /^Read AGENTS\.md, CLAUDE\.local\.md/);
});

test('the file list comes from the config', () => {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ subagentContext: { files: ['NOTES.md'] } }),
  );
  fs.writeFileSync(path.join(root, 'NOTES.md'), 'Only this\n');
  const { hookSpecificOutput } = JSON.parse(start('Plan').stdout);
  assert.match(hookSpecificOutput.additionalContext, /Contents of NOTES\.md[^]*Only this/);
  assert.doesNotMatch(hookSpecificOutput.additionalContext, /AGENTS\.md/);
});
