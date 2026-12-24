// Run: node --test src/lib/commit-message.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  TYPES,
  agentLines,
  describeRule,
  messageRule,
  readMessage,
  repoRule,
  subjectOf,
  subjectProblem,
} from './commit-message.mjs';
import { parseCall } from './git-options.mjs';
import { parseShell } from './shell.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-message-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

// The address is put together at run time: the repository's own check reads this file too.
const AGENT = ['noreply', 'anthropic.com'].join('@');
const CREDIT = `Co-Authored-By: Claude Fable 5.2 <${AGENT}>`;

function parsed(line, sub = 'commit') {
  const argv = parseShell(line).at(-1).argv;
  return parseCall(sub, argv.slice(argv.findIndex((word) => word.text === sub) + 1));
}
const read = (line, options) => readMessage(parsed(line), options);

describe('reading the message', () => {
  test('-m gives the text; several of them are paragraphs', () => {
    assert.deepEqual(read('git commit -m "fix: a"'), {
      given: true,
      worded: true,
      known: true,
      text: 'fix: a',
    });
    assert.equal(read('git commit -m "fix: a" -m "why it broke"').text, 'fix: a\n\nwhy it broke');
    assert.equal(read("git commit --message='feat(x): y'").text, 'feat(x): y');
  });

  test('the heredoc form Claude Code writes is read as it stands', () => {
    const line = `git commit -m "$(cat <<'EOF'\nfeat(x): add y\n\nBody line.\n\n${CREDIT}\nEOF\n)"`;
    assert.equal(read(line).text, `feat(x): add y\n\nBody line.\n\n${CREDIT}`);
    assert.equal(read('git commit -m "$(cat <<EOF\nfix: plain\nEOF\n)"').text, 'fix: plain');
    assert.equal(
      read('git commit -m "$(cat <<-\'END\'\n\tfix: tabbed\n\tEND\n)"').text,
      'fix: tabbed',
    );
  });

  test('a message the shell still changes is not known', () => {
    for (const line of [
      'git commit -m "$MSG"',
      'git commit -m "$(date)"',
      'git commit -m "$(cat <<EOF\nfix: $NAME\nEOF\n)"',
      'git commit -m "$(cat <<\'EOF\'\nfix: a\nEOF\necho more\n)"',
      'git commit -F -',
      'git commit -F "$FILE"',
      'git commit -m "fix: a" --trailer "$WHO"',
    ]) {
      const message = read(line);
      assert.equal(message.given, true, line);
      assert.equal(message.known, false, line);
      assert.ok(message.why, line);
    }
    // The shell parser refuses a heredoc without its end word; the reader does not rely on that.
    const open = { text: "$(cat <<'EOF'\nfix: never ends\n)", dynamic: true, quoted: true };
    assert.equal(readMessage({ values: new Map([['message', [open]]]) }).known, false);
  });

  test('-F is read from the directory of the command, when the file is there', () => {
    fs.writeFileSync(path.join(base, 'msg.txt'), 'fix: from a file\n\nbody\n');
    assert.equal(read('git commit -F msg.txt', { dir: base }).text, 'fix: from a file\n\nbody\n');
    const missing = read('git commit -F later.txt', { dir: base });
    assert.equal(missing.known, false);
    assert.match(missing.why, /later\.txt cannot be read yet/);
  });

  test('a trailer is part of the message; no message is none', () => {
    assert.equal(read(`git commit -m "fix: a" --trailer "${CREDIT}"`).text, `fix: a\n\n${CREDIT}`);
    for (const line of ['git commit --amend --no-edit', 'git commit', 'git commit -C HEAD'])
      assert.deepEqual(read(line), { given: false, worded: false, known: true, text: '' }, line);
    // A trailer alone is text without a subject; git takes `key=value` for one as well.
    assert.deepEqual(read(`git commit --amend --no-edit --trailer "${CREDIT}"`), {
      given: true,
      worded: false,
      known: true,
      text: CREDIT,
    });
    const equals = read('git commit -m "fix: a" --trailer "Reviewed-by=Ann" --trailer "$WHO"');
    assert.deepEqual([equals.worded, equals.known], [true, false]);
    assert.equal(
      read('git commit -m "fix: a" --trailer "Reviewed-by = Ann"').text,
      'fix: a\n\nReviewed-by: Ann',
    );
    assert.equal(readMessage(parsed('git tag -a v1 -m "first"', 'tag')).text, 'first');
    assert.equal(readMessage(parsed('git merge -m "take it" feat/x', 'merge')).text, 'take it');
  });
});

describe('lines that credit an agent', () => {
  test('a trailer or a closing line that names an agent is found', () => {
    const credits = [
      CREDIT,
      `Co-authored-by: Claude <${AGENT}>`,
      'co-authored-by: Claude',
      'Co-Authored-By: Copilot <123+Copilot@users.noreply.github.com>',
      'Signed-off-by: Claude Code <claude@example.com>',
      'Generated-by: ChatGPT',
      '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
      'Generated with Claude Code',
      'Written by Copilot',
      'Claude-Session: abc123',
      'https://claude.ai/code/session_01abc',
    ];
    for (const line of credits) assert.deepEqual(agentLines(`fix: a\n\n${line}\n`), [line], line);
  });

  test('a person, and a subject about such lines, is left alone', () => {
    const fine = [
      'Co-authored-by: Claude Dupont <claude.dupont@example.com>',
      'Co-authored-by: Devin Smith <devin@example.com>',
      'Signed-off-by: Jane Doe <jane@example.com>',
      'fix: drop "Generated with Claude Code" from the pull request text',
      'docs: how Co-Authored-By: Claude lines are refused',
      'feat(guard): refuse commits generated by Claude without review',
      'Reviewed-by: Claude',
    ];
    for (const line of fine) assert.deepEqual(agentLines(line), [], line);
    assert.deepEqual(agentLines(`${fine.join('\n')}\n`), []);
  });

  test('at most three lines are listed', () => {
    assert.equal(agentLines(Array(5).fill(CREDIT).join('\n')).length, 3);
  });
});

describe('the rule of a repository', () => {
  const repo = (name, files = {}) => {
    const top = path.join(base, name);
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(top, rel)), { recursive: true });
      fs.writeFileSync(path.join(top, rel), text);
    }
    fs.mkdirSync(top, { recursive: true });
    return top;
  };

  test('a config of a commit linter, a hook or a template is the repository own rule', () => {
    assert.equal(repoRule(repo('none', { 'package.json': '{"name":"x"}' })), null);
    assert.equal(repoRule(null), null);
    const cases = {
      'commitlint.config.js': 'export default {};',
      '.commitlintrc.json': '{}',
      '.czrc': '{}',
      '.gitlint': '',
      '.husky/commit-msg': 'npx commitlint --edit "$1"',
      '.gitmessage': '# type: subject',
    };
    for (const [file, text] of Object.entries(cases))
      assert.deepEqual(repoRule(repo(`has-${file.replace(/\W/g, '')}`, { [file]: text })), {
        source: file,
      });
    assert.deepEqual(repoRule(repo('pkg', { 'package.json': '{"commitlint": {"extends": []}}' })), {
      source: 'package.json',
    });
    assert.deepEqual(repoRule(repo('left', { 'lefthook.yml': 'commit-msg:\n  commands: {}\n' })), {
      source: 'lefthook.yml',
    });
    assert.equal(
      repoRule(repo('left2', { 'lefthook.yml': 'pre-commit:\n  commands: {}\n' })),
      null,
    );
  });

  test('a hook counts from the hooks path and from the git directories', () => {
    const top = repo('hooked', {
      'tools/hooks/commit-msg': '#!/bin/sh',
      'gd/hooks/commit-msg': '',
    });
    assert.deepEqual(repoRule(top, { hooksPath: 'tools/hooks' }), {
      source: 'the commit-msg hook in tools/hooks',
    });
    assert.deepEqual(repoRule(top, { gitDirs: [path.join(top, 'gd')] }), {
      source: 'the commit-msg hook in gd/hooks',
    });
    // With a hooks path git runs no hook of the git directory; `~` is the home directory.
    const both = { hooksPath: 'no/hooks', gitDirs: [path.join(top, 'gd')] };
    assert.equal(repoRule(top, both), null);
    const home = path.join(top, 'tools');
    assert.deepEqual(repoRule(repo('elsewhere'), { hooksPath: '~/hooks', home }), {
      source: 'the commit-msg hook in ~/hooks',
    });
    // husky points the hooks path at a folder with a stub for every hook, beside its runner.
    const husky = repo('husky', {
      'web/.husky/_/h': '',
      'web/.husky/_/commit-msg': '. "$(dirname "$0")/h"',
      'web/.husky/pre-commit': 'npm test',
    });
    assert.equal(repoRule(husky, { hooksPath: 'web/.husky/_' }), null);
    fs.writeFileSync(path.join(husky, 'web/.husky/commit-msg'), 'npx commitlint --edit "$1"');
    assert.deepEqual(repoRule(husky, { hooksPath: 'web/.husky/_' }), {
      source: 'the commit-msg hook in web/.husky',
    });
    const sample = repo('sample', { 'gd/hooks/commit-msg.sample': '' });
    assert.equal(repoRule(sample, { gitDirs: [path.join(sample, 'gd')] }), null);
    assert.deepEqual(repoRule(sample, { template: '~/.gitmessage' }), {
      source: 'commit.template (~/.gitmessage)',
    });
  });

  test('the setting decides which rule applies', () => {
    const own = { source: 'commitlint.config.js' };
    assert.deepEqual(messageRule('auto', own), { kind: 'own', source: own.source });
    assert.equal(messageRule('auto', null).kind, 'types');
    assert.equal(messageRule(undefined, null).kind, 'types');
    assert.equal(messageRule('no such value', own).kind, 'own');
    assert.equal(messageRule('conventional', own).kind, 'types');
    assert.deepEqual(messageRule('off', own), { kind: 'off' });
    assert.deepEqual(messageRule({ types: ['add', 'fix'] }, own).types, ['add', 'fix']);
    const pattern = messageRule({ pattern: '^[A-Z]+-\\d+: \\S', example: 'ABC-12: add login' });
    assert.equal(pattern.kind, 'pattern');
    const broken = messageRule({ pattern: '([' });
    assert.equal(broken.kind, 'types');
    assert.equal(broken.broken, '([');
    assert.equal(messageRule({}).kind, 'types');
    assert.deepEqual(messageRule('auto').types, TYPES);
  });
});

describe('the subject', () => {
  const standard = messageRule('auto');
  const problem = (text, rule = standard) => subjectProblem(text, rule);

  test('a type, an optional scope and a subject pass', () => {
    for (const text of [
      'fix: a',
      'feat(session-queue): a waiting session keeps its place',
      'feat(api)!: drop the old route',
      'chore!: bump',
      'docs(readme): x\n\nbody: not a subject',
      '\n  fix: after a blank line',
      'Merge branch "main" into feat/x',
      'Revert "feat: x"',
      'fixup! feat: x',
    ])
      assert.equal(problem(text), null, text);
  });

  test('any other subject is reported as it stands', () => {
    for (const text of [
      'session queue: a waiting session keeps its place',
      'x',
      'Fix: capital type',
      'fix:no space',
      'fix(): empty scope',
      'feature: unknown type',
      'wip',
      '',
    ])
      assert.deepEqual(problem(text), { subject: subjectOf(text) }, text);
  });

  test('a rule of the user replaces the types or the whole form', () => {
    const types = messageRule({ types: ['add'] });
    assert.equal(problem('add: x', types), null);
    assert.deepEqual(problem('fix: x', types), { subject: 'fix: x' });
    const pattern = messageRule({ pattern: '^[A-Z]+-\\d+: \\S', example: 'ABC-12: add login' });
    assert.equal(problem('ABC-12: add login', pattern), null);
    assert.deepEqual(problem('fix: x', pattern), { subject: 'fix: x' });
    assert.equal(problem('anything', messageRule('off')), null);
    assert.equal(problem('anything', messageRule('auto', { source: '.gitlint' })), null);
  });

  test('a rule is put into words', () => {
    assert.match(
      describeRule(standard),
      /`type\(scope\): subject` with the type one of feat, fix,/,
    );
    assert.match(describeRule(standard), /as in "feat\(scope\): what changed"/);
    assert.equal(describeRule(messageRule('auto', { source: '.gitlint' })), 'the rule in .gitlint');
    assert.equal(
      describeRule(messageRule({ pattern: '^X', example: 'X1' })),
      'the pattern ^X, as in "X1"',
    );
    assert.equal(describeRule(messageRule('off')), 'no rule');
  });
});
