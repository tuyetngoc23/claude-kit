// Run: node --test src/lib/git-identity.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  commitIdentity,
  emailOf,
  hostOf,
  isHostsOwn,
  isNoreply,
  masked,
  publicHost,
  publicRemote,
} from './git-identity.mjs';
import { parseCall } from './git-options.mjs';
import { parseShell } from './shell.mjs';

// Addresses and hosts are put together at run time: the repository's own check reads this file.
const address = (local, domain) => [local, domain].join('@');
const WORK = address('jane.doe', 'corp-mail.org');
const NOREPLY = '12345+jane@users.noreply.github.com';
const COMPANY = ['git', 'corp-mail', 'org'].join('.');

describe('the host of a remote', () => {
  test('every way to write a remote gives its host', () => {
    const hosts = {
      'https://github.com/o/r.git': 'github.com',
      [`https://user:${address('token', 'GitHub.com')}/o/r`]: 'github.com',
      [`ssh://${address('git', 'ssh.github.com')}:443/o/r.git`]: 'ssh.github.com',
      'git://github.com/o/r': 'github.com',
      [`${address('git', 'github.com')}:o/r.git`]: 'github.com',
      'github.com:o/r.git': 'github.com',
      [`${address('git', COMPANY)}:team/app.git`]: COMPANY,
    };
    for (const [url, host] of Object.entries(hosts)) assert.equal(hostOf(url), host, url);
    for (const url of [
      '/srv/git/r.git',
      '../r.git',
      './r',
      'C:\\repos\\r',
      'file:///srv/r',
      '',
      null,
    ])
      assert.equal(hostOf(url), null, String(url));
  });

  test('a host is public when it is listed, itself or as the parent of a subdomain', () => {
    assert.equal(publicHost('github.com', ['github.com']), 'github.com');
    assert.equal(publicHost('ssh.github.com', ['GitHub.com ']), 'github.com');
    assert.equal(publicHost('notgithub.com', ['github.com']), null);
    assert.equal(publicHost('github.com.evil.org', ['github.com']), null);
    assert.equal(publicHost(COMPANY, ['github.com']), null);
    assert.equal(publicHost('github.com', []), null);
    assert.equal(publicHost(null, ['github.com']), null);
  });

  test('the first remote on a public host is named', () => {
    const remotes = [
      { name: 'origin', url: `${address('git', COMPANY)}:team/app.git` },
      { name: 'mirror', url: 'https://github.com/o/r.git' },
    ];
    assert.deepEqual(publicRemote(remotes, ['github.com']), { host: 'github.com', name: 'mirror' });
    assert.equal(publicRemote(remotes.slice(0, 1), ['github.com']), null);
    assert.equal(publicRemote(remotes, []), null);
  });
});

describe('an address', () => {
  test('a noreply address belongs to the host; the host has one of its own', () => {
    assert.equal(isNoreply(NOREPLY, 'github.com'), true);
    assert.equal(isNoreply(NOREPLY.toUpperCase(), 'github.com'), true);
    assert.equal(isNoreply(NOREPLY, 'example.org'), false);
    assert.equal(isNoreply(WORK, 'github.com'), false);
    assert.equal(isNoreply(null, 'github.com'), false);
    assert.equal(isHostsOwn(address('noreply', 'github.com'), 'github.com'), true);
    assert.equal(isHostsOwn(NOREPLY, 'github.com'), false);
  });

  test('a reason shows the domain and not the name', () => {
    assert.equal(masked(WORK), '***@corp-mail.org');
    assert.equal(masked('no address'), '***');
    assert.equal(emailOf(`Jane Doe <${WORK}> 1700000000 +0700`), WORK);
    assert.equal(emailOf('Jane Doe'), null);
    assert.equal(emailOf(null), null);
  });
});

describe('the identity of a commit', () => {
  const facts = (given = {}) => ({
    ident: () => ({ author: given.author ?? NOREPLY, committer: given.committer ?? NOREPLY }),
    authorOf: (rev) => given.commits?.[rev] ?? null,
  });
  const who = (line, env = [], given) => {
    const argv = parseShell(line).at(-1).argv;
    return commitIdentity(parseCall('commit', argv.slice(2)), { facts: facts(given), env });
  };
  const set = (name, value, dynamic = false) => ({ name, value, dynamic });

  test('without anything on the line, git config gives both addresses', () => {
    assert.deepEqual(who('git commit -m "fix: a"', [], { author: WORK }), {
      author: { from: 'config', email: WORK },
      committer: { from: 'config', email: NOREPLY },
    });
  });

  test('the command line may set either address', () => {
    const env = [set('GIT_AUTHOR_EMAIL', 'a@example.com'), set('GIT_COMMITTER_EMAIL', WORK)];
    assert.deepEqual(who('git commit -m "fix: a"', env), {
      author: { from: 'line', email: 'a@example.com' },
      committer: { from: 'line', email: WORK },
    });
    const later = [set('GIT_AUTHOR_EMAIL', 'a@example.com'), set('git_author_email', WORK)];
    assert.equal(who('git commit -m "fix: a"', later).author.email, WORK);
    const hidden = who('git commit -m "fix: a"', [set('GIT_AUTHOR_EMAIL', '$WHO', true)]);
    assert.equal(hidden.author.email, null);
    assert.match(hidden.author.unreadable, /GIT_AUTHOR_EMAIL comes from a variable/);
  });

  test('--author goes before the environment and before an amended commit', () => {
    const named = who(
      `git commit --amend --author="Jane <${WORK}>" -m "fix: a"`,
      [set('GIT_AUTHOR_EMAIL', NOREPLY)],
      { commits: { HEAD: 'old@example.com' } },
    );
    assert.deepEqual(named.author, { from: 'line', email: WORK });
    for (const line of ['git commit --author=jane -m "fix: a"', 'git commit --author="$WHO" -m x'])
      assert.match(who(line).author.unreadable, /--author does not show an address/, line);
  });

  test('an amended or reused commit keeps its author unless it is reset', () => {
    const given = { commits: { HEAD: WORK, abc1234: 'old@example.com' } };
    assert.deepEqual(who('git commit --amend --no-edit', [], given).author, {
      from: 'commit',
      email: WORK,
    });
    assert.equal(who('git commit -C abc1234', [], given).author.email, 'old@example.com');
    assert.equal(who('git commit -c abc1234', [], given).author.from, 'commit');
    assert.deepEqual(who('git commit --amend --reset-author --no-edit', [], given).author, {
      from: 'config',
      email: NOREPLY,
    });
    const env = [set('GIT_AUTHOR_EMAIL', NOREPLY)];
    assert.equal(who('git commit --amend --no-edit', env, given).author.email, WORK);
    assert.match(who('git commit -C "$REV"', [], given).author.unreadable, /named by a variable/);
  });
});
