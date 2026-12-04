// Run: node --test test/skills.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const skillsDir = new URL('../skills/', import.meta.url);
const skills = fs
  .readdirSync(skillsDir)
  .map((name) => ({ name, file: new URL(`${name}/SKILL.md`, skillsDir) }))
  .filter(({ file }) => fs.existsSync(file))
  .map(({ name, file }) => ({ name, text: fs.readFileSync(file, 'utf8') }));

// The two forms Claude Code runs while it loads a skill: a ```! block and !`command`.
const inlineCommands = (text) =>
  [...text.matchAll(/```!\s*\n?([\s\S]*?)\n?```/g), ...text.matchAll(/(?<=^|\s)!`([^`]+)`/gm)].map(
    (match) => match[1].trim(),
  );

const bashRules = (text) => {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const allowed = /^allowed-tools:(.*(?:\n(?![\w-]+:).*)*)/m.exec(frontmatter)?.[1] ?? '';
  return [...allowed.matchAll(/Bash\(([^)]*)\)/g)].map((match) => match[1]);
};

// Claude Code reads a trailing " *" as optional arguments: `ckit map *` also allows `ckit map`.
const allows = (rule, command) =>
  rule.endsWith(' *')
    ? command === rule.slice(0, -2) || command.startsWith(rule.slice(0, -1))
    : command === rule;

describe('skills', () => {
  // Claude Code cannot ask about a command it runs while loading a skill: without a matching rule
  // the skill does not load in plan mode.
  test('every inline command is a plain command that its skill allows', () => {
    const inline = skills.flatMap(({ name, text }) =>
      inlineCommands(text).map((command) => ({ name, command, rules: bashRules(text) })),
    );
    assert.notEqual(inline.length, 0, 'no inline command found: the patterns match nothing');
    const refused = inline.flatMap(({ name, command, rules }) => {
      const where = `skills/${name}/SKILL.md: \`${command}\``;
      // Claude Code checks each part of a compound command on its own; this test cannot.
      if (/[;&|<>`\n]|\$\(/.test(command)) return [`${where} is not one plain command`];
      if (rules.some((rule) => allows(rule, command))) return [];
      return [`${where} matches none of its allowed-tools (${rules.join(', ') || 'none'})`];
    });
    assert.equal(
      refused.length,
      0,
      `${refused.join('\n')}\nWrite an inline command the way a Bash(…) rule of its skill names it.`,
    );
  });
});
