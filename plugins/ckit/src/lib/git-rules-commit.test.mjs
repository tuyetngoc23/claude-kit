// Run: node --test src/lib/git-rules-commit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { messageRule } from './commit-message.mjs';
import { parseCall } from './git-options.mjs';
import { ask, deny, run, READ } from './git-rules-base.mjs';
import {
  carried,
  commitChecks,
  commitNotice,
  commitSettings,
  commitStatus,
  messageChecks,
  pushChecks,
  repositoryRule,
} from './git-rules-commit.mjs';
import { parseShell } from './shell.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-commit-rules-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

// Every sample is put together at run time: the repository's own check reads this file too.
const join = (...parts) => parts.join('');
const address = (local, domain) => [local, domain].join('@');
const WORK = address('jane.doe', 'corp-mail.org');
const OTHER = address('sam', 'corp-mail.org');
const NOREPLY = '12345+jane@users.noreply.github.com';
const CREDIT = `Co-Authored-By: Claude Fable 5.2 <${address('noreply', 'anthropic.com')}>`;
const KEY = join('AK', 'IA', 'ABCDEFGHIJKLMNOP');
const GITHUB = [{ name: 'origin', url: 'https://github.com/o/r.git', push: true }];
const COMPANY = [
  { name: 'origin', url: `${address('git', 'code.corp-mail.org')}:t/a.git`, push: true },
];
const added = (file, ...rows) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,0 +1,${rows.length} @@`,
    ...rows.map((row) => `+${row}`),
  ].join('\n');

// A repository as git-facts.mjs would describe it. `patches` maps the arguments of a diff to
// its text, null for one git does not give; `read` collects which were asked for.
function repo(given = {}) {
  const state = {
    top: path.join(base, 'none'),
    remotes: GITHUB,
    author: NOREPLY,
    committer: NOREPLY,
    own: [NOREPLY],
    unborn: false,
    patches: {},
    config: {},
    commits: {},
    going: null,
    goingPatch: '',
    ...given,
  };
  const read = [];
  const calls = [];
  const text = (value) => (value === null ? { ok: false, text: '' } : { ok: true, text: value });
  const facts = {
    location: () => ({ exists: true, top: state.top, gitDir: path.join(state.top, '.git') }),
    commonDir: () => path.join(state.top, '.git'),
    config: () => new Map(Object.entries(state.config).map(([key, value]) => [key, [value]])),
    remoteUrls: () => state.remotes,
    ident: () => ({ author: state.author, committer: state.committer }),
    authorOf: (rev) => state.commits[rev] ?? null,
    ownEmails: () => new Set(state.own.map((email) => email.toLowerCase())),
    unborn: () => state.unborn,
    remaining: () => 3000,
    patch: (args) => {
      read.push(args.join(' '));
      return text(
        state.patches[args.join(' ')] ?? (state.patches[args.join(' ')] === null ? null : ''),
      );
    },
    outgoing: (remote, sources, max) => {
      calls.push({ remote, sources, max });
      return state.going;
    },
    outgoingPatch: () => text(state.goingPatch),
  };
  return { facts, read, calls };
}

function parsed(line, sub = 'commit') {
  const argv = parseShell(line).at(-1).argv;
  return parseCall(sub, argv.slice(argv.findIndex((word) => word.text === sub) + 1));
}
const context = (given = {}, policy = {}, extra = {}) => {
  const made = repo(given);
  return {
    ...made,
    ctx: {
      facts: made.facts,
      rules: commitSettings(policy),
      env: [],
      dir: base,
      login: null,
      ...extra,
    },
  };
};
const check = (line, given, policy, extra, busy) =>
  commitChecks(parsed(line), context(given, policy, extra).ctx, busy);

describe('the settings', () => {
  test('every check is on unless the config says otherwise', () => {
    assert.deepEqual(commitSettings(undefined), {
      agent: true,
      message: 'auto',
      hosts: ['github.com'],
      leaks: 'ask',
      words: [],
    });
    const set = commitSettings({
      agentAttribution: 'allow',
      commitMessage: 'off',
      publicHosts: [],
      leaks: 'off',
      privateWords: [' Acme ', 7, ''],
    });
    assert.deepEqual(set, {
      agent: false,
      message: 'off',
      hosts: [],
      leaks: 'off',
      words: ['Acme'],
    });
  });

  test('a value nobody defined keeps the check on', () => {
    const odd = commitSettings({
      agentAttribution: 'alow',
      leaks: 'of',
      publicHosts: 'github.com',
    });
    assert.equal(odd.agent, true);
    assert.equal(odd.leaks, 'ask');
    assert.deepEqual(odd.hosts, ['github.com']);
  });
});

describe('the message of a commit', () => {
  test('a commit that fits every rule passes, and so does any commit without the rules', () => {
    assert.deepEqual(check('git commit -m "fix(queue): keep the place"'), {
      deny: null,
      ask: null,
    });
    const { facts } = repo({ author: WORK });
    const bare = commitChecks(parsed(`git commit -m "x" --trailer "${CREDIT}"`), { facts });
    assert.deepEqual(bare, { deny: null, ask: null });
  });

  test('a subject without a type is refused with the form it has to take', () => {
    const { deny: refusal, ask: question } = check('git commit -m "session queue: keep the place"');
    assert.equal(question, null);
    assert.equal(refusal.tier, 'deny');
    assert.match(
      refusal.reason,
      /^The subject "session queue: keep the place" does not have the form/,
    );
    assert.match(refusal.reason, /`type\(scope\): subject` with the type one of feat, fix, chore,/);
    assert.match(refusal.reason, /policy\.commitMessage/);
    const long = check(`git commit -m "${'word '.repeat(30)}"`).deny.reason;
    assert.match(long, /^The subject "(word ){12}…" does not/);
  });

  test('a line that credits an agent is refused, in the message or as a trailer', () => {
    for (const line of [
      `git commit -m "fix: a" -m "${CREDIT}"`,
      `git commit -m "fix: a" --trailer "${CREDIT}"`,
      `git commit -m "$(cat <<'EOF'\nfix: a\n\n${CREDIT}\nEOF\n)"`,
    ]) {
      const refusal = check(line).deny;
      assert.match(
        refusal.reason,
        /^The message credits an AI agent \("Co-Authored-By: Claude Fable/,
        line,
      );
      assert.match(refusal.reason, /goes before Claude Code's own note about attribution/, line);
    }
  });

  test('a trailer without a message, and one written with =, is read as well', () => {
    const keeps = `git commit --amend --no-edit --trailer "${CREDIT}"`;
    assert.match(check(keeps).deny.reason, /^The message credits an AI agent/);
    const equals = `git commit -m "fix: a" --trailer "${CREDIT.replace(': ', '=')}"`;
    assert.match(check(equals).deny.reason, /^The message credits an AI agent \("Co-Authored-By: /);
    // Trailers bring no subject: the message they are added to is not this command's.
    const person = `git commit --amend --no-edit --trailer "Reviewed-by: Ann <${OTHER}>"`;
    assert.deepEqual(check(person, { remotes: COMPANY }), { deny: null, ask: null });
  });

  test('an agent as the author or the committer is the same credit', () => {
    const agent = address('noreply', 'anthropic.com');
    const company = { remotes: COMPANY };
    const set = (name, value) => ({ env: [{ name, value, dynamic: false }] });
    const named = `git commit -m "fix: a" --author="Claude <${agent}>"`;
    assert.match(
      check(named, company).deny.reason,
      /^This command makes an AI agent the author or committer of the commit \("Claude </,
    );
    for (const [name, value] of [
      ['GIT_AUTHOR_NAME', 'Claude Code'],
      ['GIT_COMMITTER_EMAIL', agent],
    ])
      assert.match(
        check('git commit -m "fix: a"', company, {}, set(name, value)).deny.reason,
        /makes an AI agent the author or committer/,
        name,
      );
    const person = `git commit -m "fix: a" --author="Claude Dupont <${OTHER}>"`;
    assert.deepEqual(check(person, company), { deny: null, ask: null });
    assert.equal(check(named, company, { agentAttribution: 'allow' }).deny, null);
    const merge = parsed('git merge feat/x', 'merge');
    const merged = messageChecks(merge, { ...context().ctx, ...set('GIT_AUTHOR_NAME', 'Claude') });
    assert.match(merged.reason, /^This command makes an AI agent the author/);
  });

  test('every reason comes in one refusal', () => {
    const refusal = check(`git commit -m "wip" -m "${CREDIT}"`, { author: WORK }).deny;
    const rows = refusal.reason.split('\n');
    assert.equal(rows.length, 3);
    assert.match(rows[0], /^The message credits an AI agent/);
    assert.match(rows[1], /^The subject "wip" does not/);
    assert.match(rows[2], /^This repository has a remote on github\.com/);
  });

  test('the config switches each rule off by itself', () => {
    const credit = `git commit -m "fix: a" -m "${CREDIT}"`;
    assert.equal(check(credit, {}, { agentAttribution: 'allow' }).deny, null);
    assert.match(
      check('git commit -m "wip"', {}, { agentAttribution: 'allow' }).deny.reason,
      /subject/,
    );
    assert.equal(check('git commit -m "wip"', {}, { commitMessage: 'off' }).deny, null);
    assert.match(
      check(`git commit -m "wip" -m "${CREDIT}"`, {}, { commitMessage: 'off' }).deny.reason,
      /^The message credits/,
    );
    const typed = { commitMessage: { types: ['add'], example: 'add: a door' } };
    assert.equal(check('git commit -m "add: a door"', {}, typed).deny, null);
    assert.match(
      check('git commit -m "fix: a"', {}, typed).deny.reason,
      /one of add, as in "add: a door"/,
    );
  });

  test('a message ckit cannot read is refused while a rule needs it', () => {
    const refusal = check('git commit -m "$MSG"').deny;
    assert.match(
      refusal.reason,
      /^ckit cannot read the message of this command \(it comes from a variable/,
    );
    assert.match(refusal.reason, /Write it out with -m/);
    const none = { agentAttribution: 'allow', commitMessage: 'off' };
    assert.equal(check('git commit -m "$MSG"', {}, none).deny, null);
    assert.match(
      check('git commit -m "$MSG"', {}, { commitMessage: 'off' }).deny.reason,
      /cannot read/,
    );
  });

  test('git writes some subjects itself, and those are not judged', () => {
    for (const busy of [{ merge: true }, { pick: true }, { revert: true }, { rebase: true }])
      assert.equal(check('git commit -m "take the other side"', {}, {}, {}, busy).deny, null);
    assert.match(
      check(`git commit -m "x" -m "${CREDIT}"`, {}, {}, {}, { merge: true }).deny.reason,
      /^The message credits/,
    );
    for (const line of [
      'git commit --fixup HEAD',
      'git commit --amend --no-edit',
      'git commit -C HEAD',
      'git commit',
    ])
      assert.equal(check(line).deny, null, line);
    assert.equal(check('git commit --squash HEAD -m "note for the squash"').deny, null);
    assert.match(check('git commit --amend -m "wip"').deny.reason, /subject "wip"/);
  });

  test('a repository with a rule of its own is left to that rule', () => {
    const top = path.join(base, 'own');
    fs.mkdirSync(top);
    fs.writeFileSync(path.join(top, '.commitlintrc.json'), '{}');
    assert.equal(check('git commit -m "Whatever the linter takes"', { top }).deny, null);
    assert.match(
      check(`git commit -m "x" -m "${CREDIT}"`, { top }).deny.reason,
      /^The message credits/,
    );
    assert.match(
      check('git commit -m "wip"', { top }, { commitMessage: 'conventional' }).deny.reason,
      /subject/,
    );
    const { ctx } = context({ top });
    assert.deepEqual(repositoryRule(ctx), { kind: 'own', source: '.commitlintrc.json' });
    const hooked = context({ config: { 'commit.template': '.gitmessage.txt' } });
    assert.equal(repositoryRule(hooked.ctx).source, 'commit.template (.gitmessage.txt)');
  });

  test('a merge or a tag is checked for the line alone', () => {
    const { ctx } = context();
    assert.equal(messageChecks(parsed('git merge -m "take it" feat/x', 'merge'), ctx), null);
    assert.equal(messageChecks(parsed('git merge feat/x', 'merge'), ctx), null);
    const tagged = messageChecks(parsed(`git tag -a v1 -m "first" -m "${CREDIT}"`, 'tag'), ctx);
    assert.match(tagged.reason, /^The message credits/);
    assert.match(
      messageChecks(parsed('git tag -a v1 -m "$NOTE"', 'tag'), ctx).reason,
      /cannot read/,
    );
    const open = context({}, { agentAttribution: 'allow' }).ctx;
    assert.equal(messageChecks(parsed(`git tag -a v1 -m "${CREDIT}"`, 'tag'), open), null);
    assert.equal(
      messageChecks(parsed(`git tag -a v1 -m "${CREDIT}"`, 'tag'), { facts: ctx.facts }),
      null,
    );
  });
});

describe('the address of a commit', () => {
  const fine = 'git commit -m "fix: a"';

  test('on a public host the address from git config has to be a noreply one', () => {
    const refusal = check(fine, { author: WORK, committer: WORK }).deny;
    assert.equal(refusal.reason.split('\n').length, 1);
    assert.match(refusal.reason, /remote on github\.com \("origin"\)/);
    assert.match(refusal.reason, /would carry \*\*\*@corp-mail\.org \(git's user\.email here\)/);
    assert.match(refusal.reason, /`! git config user\.email <their noreply address>`/);
    assert.doesNotMatch(refusal.reason, /jane/);
    assert.equal(check(fine).deny, null);
  });

  test('a repository that goes to no public host keeps any address', () => {
    assert.equal(check(fine, { author: WORK, remotes: COMPANY }).deny, null);
    assert.equal(check(fine, { author: WORK, remotes: [] }).deny, null);
    assert.equal(check(fine, { author: WORK }, { publicHosts: [] }).deny, null);
    const listed = { publicHosts: ['corp-mail.org'] };
    assert.match(
      check(fine, { author: WORK, remotes: COMPANY }, listed).deny.reason,
      /code\.corp-mail\.org|corp-mail\.org/,
    );
    assert.equal(check(fine, { author: null, committer: null }).deny, null);
  });

  test('an address the command sets itself is refused, or asked about when it is a noreply one', () => {
    const set = (value, dynamic = false) => ({
      env: [{ name: 'GIT_AUTHOR_EMAIL', value, dynamic }],
    });
    assert.match(
      check(fine, {}, {}, set(WORK)).deny.reason,
      /this command sets \*\*\*@corp-mail\.org itself/,
    );
    assert.match(
      check(fine, {}, {}, set('$WHO', true)).deny.reason,
      /cannot read the address this command sets/,
    );
    const asked = check(fine, {}, {}, set(NOREPLY));
    assert.equal(asked.deny, null);
    assert.equal(asked.ask.tier, 'ask');
    assert.equal(asked.ask.person, false);
    assert.match(asked.ask.reason, /sets the address of the commit itself/);
    assert.match(
      check(`git commit --author="J <${WORK}>" -m "fix: a"`).deny.reason,
      /sets \*\*\*@corp-mail\.org itself/,
    );
  });

  test('an amended commit keeps the address of its author', () => {
    const refusal = check('git commit --amend --no-edit', { commits: { HEAD: WORK } }).deny;
    assert.match(refusal.reason, /takes its author from carries \*\*\*@corp-mail\.org/);
    assert.match(refusal.reason, /add --reset-author/);
    assert.equal(
      check('git commit --amend --reset-author --no-edit', { commits: { HEAD: WORK } }).deny,
      null,
    );
  });
});

describe('what a commit holds', () => {
  const fine = 'git commit -m "fix: a"';
  const leak = { '--cached': added('src/a.ts', `const id = "${KEY}";`) };

  test('a finding is put to the user, with the place and the kind and never the text', () => {
    const { deny: refusal, ask: question } = check(fine, { patches: leak });
    assert.equal(refusal, null);
    assert.equal(question.tier, 'ask');
    assert.equal(question.person, true);
    const rows = question.reason.split('\n');
    assert.match(
      rows[0],
      /^ckit found lines in this commit that look like secrets or private data \(the repository goes to github\.com/,
    );
    assert.equal(rows[1], '  src/a.ts:1  AWS access key');
    assert.match(rows[2], /^Approve only if every one of them is meant to be in the repository/);
    assert.doesNotMatch(question.reason, new RegExp(KEY));
  });

  test('the config makes a finding a refusal, or switches the check off', () => {
    const strict = check(fine, { patches: leak }, { leaks: 'deny' });
    assert.equal(strict.ask, null);
    assert.match(strict.deny.reason, /AWS access key/);
    const made = context({ patches: leak }, { leaks: 'off' });
    assert.deepEqual(commitChecks(parsed(fine), made.ctx), { deny: null, ask: null });
    assert.deepEqual(made.read, []);
  });

  test('the patch that is read is the one the commit takes', () => {
    const asked = (line, given, busy) => {
      const made = context(given);
      commitChecks(parsed(line), made.ctx, busy);
      return made.read;
    };
    assert.deepEqual(asked(fine), ['--cached']);
    assert.deepEqual(asked('git commit -a -m "fix: a"'), ['HEAD']);
    assert.deepEqual(asked('git commit -m "fix: a" -- src/a.ts b.ts'), ['HEAD -- src/a.ts b.ts']);
    assert.deepEqual(asked('git commit -i -m "fix: a" -- src/a.ts'), [
      '--cached',
      'HEAD -- src/a.ts',
    ]);
    assert.deepEqual(asked('git commit -m "fix: a" -- "$FILES"'), ['HEAD']);
    assert.deepEqual(asked('git commit -a -m "fix: a"', { unborn: true }), ['--cached']);
    assert.deepEqual(asked(fine, {}, { merge: true }), ['--cached', '--cached MERGE_HEAD']);
  });

  test('a commit that concludes a merge answers only for what neither side had', () => {
    const mine = added('src/a.ts', `const id = "${KEY}";`, 'const fine = 1;');
    const both = { '--cached': mine, '--cached MERGE_HEAD': mine };
    assert.match(
      check(fine, { patches: both }, {}, {}, { merge: true }).ask.reason,
      /src\/a\.ts:1/,
    );
    const theirs = {
      '--cached': mine,
      '--cached MERGE_HEAD': added('src/a.ts', 'const fine = 1;'),
    };
    assert.equal(check(fine, { patches: theirs }, {}, {}, { merge: true }).ask, null);
  });

  test('a change that cannot be read as a whole is put to the user too', () => {
    const question = check(fine, { patches: { '--cached': null } }).ask;
    assert.equal(question.person, true);
    assert.match(question.reason, /^ckit could not check all of it/);
    assert.equal(check(fine, { patches: { '--cached': null } }, { leaks: 'deny' }).deny, null);
  });

  test('personal data counts only where the repository goes to a public host', () => {
    const personal = {
      '--cached': added('docs/a.md', `ask ${WORK}`, 'host: acme-internal', 'by alicew'),
    };
    const words = { privateWords: ['Acme'] };
    const rows = check(fine, { patches: personal }, words, { login: 'alicew' }).ask.reason.split(
      '\n',
    );
    assert.deepEqual(rows.slice(1, 4), [
      '  docs/a.md:1  e-mail address',
      '  docs/a.md:2  private word (policy.privateWords)',
      '  docs/a.md:3  login name of this machine',
    ]);
    assert.equal(
      check(fine, { patches: personal, remotes: COMPANY }, words, { login: 'alicew' }).ask,
      null,
    );
    const secret = check(fine, { patches: leak, remotes: COMPANY }).ask;
    assert.match(
      secret.reason,
      /^ckit found lines in this commit that look like secrets or private data:/,
    );
  });

  test('the message is read for secrets as well', () => {
    const question = check(`git commit -m "fix: a" -m "key ${KEY}"`).ask;
    assert.match(question.reason, /the commit message:3 {2}AWS access key/);
  });

  test('a question about the address and one about a finding come together', () => {
    const env = [{ name: 'GIT_COMMITTER_EMAIL', value: NOREPLY, dynamic: false }];
    const question = check(fine, { patches: leak }, {}, { env }).ask;
    assert.equal(question.person, true);
    assert.match(question.reason, /sets the address of the commit itself[\s\S]*\nckit found lines/);
  });
});

describe('the commits of a push', () => {
  const SHA = 'a'.repeat(40);
  const commit = (given = {}) => ({
    sha: SHA,
    name: 'Jane Doe',
    email: NOREPLY,
    committer: NOREPLY,
    ...given,
  });
  const push = (given, policy, target = {}) => {
    const made = context(given, policy);
    const found = pushChecks(parsed('git push origin HEAD', 'push'), made.ctx, {
      remote: 'origin',
      sources: ['HEAD'],
      ...target,
    });
    return { ...found, calls: made.calls };
  };
  const log = (name, ...rows) =>
    `\u0001${SHA}\0${name}\0x@example.com\n\n${added('src/a.ts', ...rows)}`;

  test('nothing is looked at without the rules, without commits to send or with all switched off', () => {
    const { facts } = repo();
    const bare = pushChecks(
      parsed('git push', 'push'),
      { facts },
      { remote: 'origin', sources: ['HEAD'] },
    );
    assert.deepEqual(bare, { deny: null, ask: null });
    assert.deepEqual(
      push({ going: { commits: [commit()], more: false } }, {}, { sources: [] }).calls,
      [],
    );
    const off = push(
      { remotes: COMPANY, going: { commits: [commit()], more: false } },
      { leaks: 'off' },
    );
    assert.deepEqual(off.calls, []);
    assert.deepEqual(push({ going: null }).ask, null);
    assert.deepEqual(push({ going: { commits: [], more: false } }).deny, null);
  });

  test('only what the remote does not hold yet is asked for', () => {
    const named = push({ going: { commits: [commit()], more: false } });
    assert.deepEqual(named.calls, [{ remote: 'origin', sources: ['HEAD'], max: 200 }]);
    assert.deepEqual({ deny: named.deny, ask: named.ask }, { deny: null, ask: null });
    const url = push(
      { going: { commits: [commit({ email: WORK })], more: false }, own: [WORK] },
      {},
      { remote: 'https://github.com/o/other.git' },
    );
    assert.equal(url.calls[0].remote, null);
    assert.match(url.deny.reason, /show your own address/);
  });

  test('a commit with the own address is refused, one with the address of another is asked about', () => {
    const going = {
      commits: [
        commit({ email: WORK }),
        commit({ sha: 'b'.repeat(40), name: 'Sam', email: OTHER }),
      ],
      more: false,
    };
    const found = push({ going, own: [NOREPLY, WORK.toUpperCase()] });
    assert.match(
      found.deny.reason,
      /^git push would publish 1 commit on github\.com that show your own address \*\*\*@corp-mail\.org to everyone: aaaaaaa\./,
    );
    assert.match(found.deny.reason, /--reset-author/);
    assert.equal(found.ask.person, true);
    assert.match(
      found.ask.reason,
      /^git push would publish 1 commit on github\.com whose author or committer address is no noreply address: bbbbbbb \(Sam\)\./,
    );
    const web = push({
      going: { commits: [commit({ committer: address('noreply', 'github.com') })], more: false },
    });
    assert.deepEqual({ deny: web.deny, ask: web.ask }, { deny: null, ask: null });
    const internal = push({ going, remotes: COMPANY, own: [WORK] });
    assert.deepEqual({ deny: internal.deny, ask: internal.ask }, { deny: null, ask: null });
  });

  test('a finding in a commit is put to the user with the commit and its author', () => {
    const found = push({
      going: { commits: [commit()], more: false },
      goingPatch: log('Sam', `const id = "${KEY}";`),
    });
    assert.equal(found.deny, null);
    assert.equal(found.ask.person, true);
    const rows = found.ask.reason.split('\n');
    assert.match(
      rows[0],
      /^git push would publish lines that look like secrets or private data, in commits that "origin" does not hold yet:/,
    );
    assert.equal(rows[1], '  aaaaaaa (Sam)  src/a.ts:1  AWS access key');
    assert.match(rows[2], /stays in the history even when a later commit removes it/);
    const strict = push(
      {
        going: { commits: [commit()], more: false },
        goingPatch: log('Sam', `const id = "${KEY}";`),
      },
      { leaks: 'deny' },
    );
    assert.match(strict.deny.reason, /AWS access key/);
  });

  test('more commits than are read, or a patch git does not give, is said', () => {
    for (const given of [
      { going: { commits: [commit()], more: true } },
      { going: { commits: [commit()], more: false }, goingPatch: null },
    ]) {
      const found = push(given);
      assert.equal(found.ask.person, true);
      assert.match(found.ask.reason, /^ckit could not check all of it/);
    }
  });
});

describe('with the verdict of the other rules', () => {
  const question = ask('a finding', { person: true });

  test('a question is added to what the other rules say', () => {
    assert.deepEqual(carried(run(), null), run());
    assert.deepEqual(carried(run(), question), question);
    assert.deepEqual(carried(run({ taint: 'upstream' }), question), {
      ...question,
      taint: 'upstream',
    });
    assert.deepEqual(carried(ask('detached'), question), {
      tier: 'ask',
      reason: 'detached\na finding',
      person: true,
    });
    assert.deepEqual(carried(deny('protected'), question), deny('protected'));
    assert.equal(carried(READ, question), READ);
  });
});

describe('what a repository is told and shown', () => {
  const found = (given = {}) => ({
    repository: true,
    rules: commitSettings(given.policy),
    message: messageRule(given.policy?.commitMessage, given.own),
    remote: given.remote ?? null,
  });
  const github = (email) => ({
    host: 'github.com',
    name: 'origin',
    author: email,
    committer: email,
  });

  test('a repository with nothing special adds no line to the policy text', () => {
    assert.deepEqual(commitNotice(found()), []);
    assert.deepEqual(commitNotice({ ...found({ remote: github(WORK) }), repository: false }), []);
  });

  test('each thing that differs from the policy text gets a line', () => {
    assert.deepEqual(commitNotice(found({ own: { source: '.commitlintrc.json' } })), [
      "- Commit messages here follow the repository's own rule (.commitlintrc.json): read it before you write one.",
    ]);
    assert.deepEqual(commitNotice(found({ policy: { commitMessage: 'off' } })), [
      '- Commit messages here have no set form (policy.commitMessage).',
    ]);
    const typed = { commitMessage: { types: ['add', 'fix'] } };
    assert.match(
      commitNotice(found({ policy: typed }))[0],
      /^- Commit messages here: .* one of add, fix, /,
    );
    const open = { agentAttribution: 'allow', leaks: 'off' };
    assert.deepEqual(commitNotice(found({ policy: open })), [
      '- This repository allows a line that credits an AI agent (policy.agentAttribution).',
      '- The check for secrets in a commit or a push is off here (policy.leaks).',
    ]);
  });

  test('a public host is named, with the address still to set where it is none', () => {
    const [set] = commitNotice(found({ remote: github(NOREPLY) }));
    assert.match(
      set,
      /^- This repository goes to github\.com, .* Never set an address on the command line\.$/,
    );
    const [unset] = commitNotice(found({ remote: github(WORK) }));
    assert.match(
      unset,
      /git's user\.email here is not one yet, so a commit is refused until they set it/,
    );
    assert.doesNotMatch(unset, /jane/);
  });

  test('ckit doctor gets the same as lines for the user', () => {
    assert.deepEqual(commitStatus(found()), [
      'commit rules · message `type(scope): subject` with the type one of feat, fix, chore, docs, refactor, test, perf, style, build, ci, revert, as in "feat(scope): what changed"; the scope is optional · agent lines refused · leaks ask · public hosts github.com',
    ]);
    const odd = {
      agentAttribution: 'allow',
      commitMessage: { pattern: '([' },
      leaks: 'deny',
      publicHosts: [],
      privateWords: ['Acme', 'Zeta'],
    };
    const lines = commitStatus({ ...found({ policy: odd }), repository: false });
    assert.match(
      lines[0],
      / · agent lines allowed · leaks deny · public hosts none · 2 private word\(s\) \(a repository may set its own in its config\)$/,
    );
    assert.equal(
      lines[1],
      '  policy.commitMessage.pattern "([" is no regular expression, so the default form applies',
    );
    const own = commitStatus(found({ own: { source: '.gitlint' }, remote: github(NOREPLY) }));
    assert.match(own[0], /^commit rules · message left to \.gitlint · /);
    assert.equal(
      own[1],
      "  remote origin is on github.com: git's user.email here is a noreply address",
    );
    const [, unset] = commitStatus(found({ remote: github(WORK) }));
    assert.match(
      unset,
      /git's user\.email here is \*\*\*@corp-mail\.org: a commit of Claude is refused until you set/,
    );
    assert.match(
      commitStatus(found({ policy: { commitMessage: 'off' } }))[0],
      / message not checked · /,
    );
  });
});
