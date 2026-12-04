// Run: node --test test/agents.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
const plugin = JSON.parse(read('../.claude-plugin/plugin.json')).name;
const agents = fs
  .readdirSync(new URL('../agents/', import.meta.url))
  .filter((file) => file.endsWith('.md'))
  .map((file) => {
    const [, head = '', body = ''] =
      /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(read(`../agents/${file}`)) ?? [];
    const fields = Object.fromEntries(
      [...head.matchAll(/^([\w-]+):[ \t]*(.*)$/gm)].map(([, key, value]) => [key, value]),
    );
    return { name: file.replace(/\.md$/, ''), fields, body: body.trim() };
  });
const worker = agents.find((agent) => agent.name === 'worker');

describe('agents', () => {
  // Claude Code offers a plugin agent to the model as <plugin>:<name>, with this description.
  test('every agent is named after its file, says when to use it and has a prompt', () => {
    assert.notEqual(agents.length, 0);
    for (const { name, fields, body } of agents) {
      assert.equal(fields.name, name, `agents/${name}.md: name`);
      assert.ok(fields.description?.length > 40, `agents/${name}.md: description`);
      assert.notEqual(body, '', `agents/${name}.md: prompt`);
    }
  });

  // Model and effort come from the session or CLAUDE_CODE_SUBAGENT_EFFORT, as for built-in agents.
  test('the worker starts no agents of its own and pins neither model nor effort', () => {
    assert.match(worker.fields.disallowedTools, /\bAgent\b/);
    assert.deepEqual([worker.fields.model, worker.fields.effort], [undefined, undefined]);
  });

  test('the skill starts the worker under the name Claude Code gives it', () => {
    assert.ok(read('../skills/split-work/SKILL.md').includes(`\`${plugin}:worker\``));
  });

  // While other workers write, these read half-written files and take the memory of the machine.
  test('the worker is told not to run what the main session runs once', () => {
    for (const word of ['tests', 'builds', 'type-checks', 'dev server', '`ckit verify`'])
      assert.ok(worker.body.includes(word), `agents/worker.md does not name ${word}`);
  });
});
