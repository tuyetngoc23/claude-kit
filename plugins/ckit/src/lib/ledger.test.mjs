// Run: node --test src/lib/ledger.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-ledger-')));
const root = path.join(base, 'repo');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
const LINES = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
const HEAD = `${LINES.join('\n')}\n`;
fs.writeFileSync(path.join(root, 'src', 'a.ts'), HEAD);
fs.writeFileSync(path.join(root, 'src', 'crlf.ts'), HEAD.replaceAll('\n', '\r\n'));
const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('config', 'core.autocrlf', 'false');
git('add', '.');
git('commit', '-q', '-m', 'init');
const first = git('rev-parse', 'HEAD').stdout.trim();

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const ledger = await import('./ledger.mjs');
const { hashFile, merge3 } = await import('./ledger-merge.mjs');

const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
const REL = 'src/a.ts';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(ledger.LEDGER_DIR, { recursive: true, force: true });
  git('reset', '-q', '--hard', first);
  git('clean', '-fdq');
});

const file = (rel) => path.join(root, rel);
const read = (rel = REL) => fs.readFileSync(file(rel), 'utf8');
// Replaces whole lines of the working file, as an edit of one session would.
const change = (edits, rel = REL) => {
  const eol = read(rel).includes('\r\n') ? '\r\n' : '\n';
  const lines = read(rel).split(eol);
  for (const [number, text] of Object.entries(edits)) lines[number - 1] = text;
  fs.writeFileSync(file(rel), lines.join(eol));
};
const lines = (edits) => {
  const all = [...LINES];
  for (const [number, text] of Object.entries(edits)) all[number - 1] = text;
  return `${all.join('\n')}\n`;
};
// The second session comes to a file the first one changed: the content from before is kept.
const second = (id, owners, rel = REL) => {
  const before = path.join(base, 'before');
  fs.copyFileSync(file(rel), before);
  return ledger.open(rel, id, owners, before);
};
const part = (id, rel = REL) => {
  const found = ledger.onlyPart(rel, id);
  return found.ok && found.content ? { ...found, content: found.content.toString('utf8') } : found;
};
// Commits `content` as the file, without a look at the working tree.
const commit = (content, rel = REL) => {
  const staged = path.join(base, 'staged');
  fs.writeFileSync(staged, content);
  const blob = hashFile(root, rel, staged, { write: true });
  git('update-index', '--cacheinfo', `100644,${blob},${rel}`);
  git('commit', '-q', '-m', 'part');
  return blob;
};

describe('merge3', () => {
  const buffer = (edits) => Buffer.from(lines(edits));

  test('applies a change beside another one, and stops where the two touch', () => {
    const merged = merge3(buffer({ 2: 'ours' }), buffer({}), buffer({ 8: 'theirs' }));
    assert.deepEqual(
      [merged.ok, merged.content.toString()],
      [true, lines({ 2: 'ours', 8: 'theirs' })],
    );
    const touching = merge3(buffer({ 2: 'ours' }), buffer({}), buffer({ 3: 'theirs' }));
    assert.deepEqual([touching.ok, touching.why], [false, 'conflict']);
    assert.match(touching.content.toString(), /^<<<<<<< /m);
  });

  test('needs no git where one side did not change', () => {
    const ours = buffer({ 2: 'ours' });
    assert.equal(merge3(ours, buffer({}), buffer({})).content, ours);
    assert.equal(merge3(buffer({}), buffer({}), ours).content, ours);
  });

  test('names the sides of a conflict as it is told', () => {
    const labels = ['the file now', 'before', 'the draft'];
    const merged = merge3(buffer({ 2: 'x' }), buffer({}), buffer({ 2: 'y' }), { labels });
    assert.match(
      merged.content.toString(),
      /^<<<<<<< the file now\nx\n=======\ny\n>>>>>>> the draft$/m,
    );
  });

  test('leaves binary content and very large files alone', () => {
    const bin = Buffer.from([1, 0, 2]);
    assert.equal(merge3(bin, buffer({}), buffer({ 2: 'x' })).why, 'binary');
    const large = Buffer.alloc(5 * 1024 * 1024 + 1, 'a');
    assert.equal(merge3(buffer({ 2: 'y' }), buffer({}), large).why, 'large');
  });
});

describe('a file two sessions changed', () => {
  test('has no ledger until the second session comes to it', () => {
    change({ 2: 'a' });
    assert.equal(ledger.read(REL), null);
    assert.equal(ledger.holders(REL), null);
    assert.equal(ledger.stillHolds(REL, [A]), null);
    assert.equal(ledger.handOver(REL, B), null);
    assert.deepEqual(ledger.onlyPart(REL, A), { ok: false, why: 'none' });
  });

  test('a file that was as committed starts with the part of who came to it', () => {
    const record = ledger.open(REL, B, [], file(REL));
    assert.deepEqual(
      record.parts.map((entry) => entry.by),
      [[B]],
    );
    change({ 8: 'b' });
    assert.equal(part(B).whole, true);
    // The session that had recorded the file before comes back to it.
    ledger.handOver(REL, A);
    change({ 2: 'a' });
    assert.equal(part(A).content, lines({ 2: 'a' }));
    assert.equal(part(B).content, lines({ 8: 'b' }));
    assert.equal(ledger.open(REL, A, [B], file(REL)), null);
  });

  test('one after the other: each part comes apart from the other', () => {
    change({ 2: 'a' });
    const record = second(B, [A]);
    assert.deepEqual(
      record.parts.map((entry) => entry.by),
      [[A], [B]],
    );
    // Until the second session changes something, all of the file is the first one's.
    assert.equal(part(A).whole, true);
    assert.equal(part(B).nothing, true);
    change({ 8: 'b' });
    assert.deepEqual(ledger.holders(REL).sort(), [A, B]);
    assert.equal(part(A).content, lines({ 2: 'a' }));
    assert.equal(part(B).content, lines({ 8: 'b' }));
    assert.deepEqual([part(A).others, part(B).others], [[B], [A]]);
    assert.equal(read(), lines({ 2: 'a', 8: 'b' }));
  });

  test('the first session again after the second: its two parts go together', () => {
    change({ 2: 'a' });
    second(B, [A]);
    change({ 8: 'b' });
    ledger.handOver(REL, A);
    change({ 5: 'a again' });
    assert.deepEqual(
      ledger.read(REL).parts.map((entry) => entry.by[0]),
      [A, B, A],
    );
    assert.equal(part(A).content, lines({ 2: 'a', 5: 'a again' }));
    assert.equal(part(B).content, lines({ 8: 'b' }));
    // The same session twice in a row is one part.
    ledger.handOver(REL, A);
    assert.equal(ledger.read(REL).parts.length, 3);
  });

  test('changes that touch cannot be told apart, except the part that came first', () => {
    change({ 2: 'a' });
    second(B, [A]);
    change({ 3: 'b' });
    assert.equal(part(A).content, lines({ 2: 'a' }));
    assert.deepEqual(part(B), { ok: false, why: 'conflict', others: [A] });
  });

  test('line endings are kept as they are', () => {
    const rel = 'src/crlf.ts';
    change({ 2: 'a' }, rel);
    second(B, [A], rel);
    change({ 8: 'b' }, rel);
    assert.equal(part(B, rel).content, lines({ 8: 'b' }).replaceAll('\n', '\r\n'));
    assert.equal(part(A, rel).content, lines({ 2: 'a' }).replaceAll('\n', '\r\n'));
  });

  test('a new file belongs to who made it; what came after cannot go in first', () => {
    const rel = 'src/new.ts';
    fs.writeFileSync(file(rel), HEAD);
    second(B, [A], rel);
    change({ 8: 'b' }, rel);
    assert.equal(part(A, rel).content, HEAD);
    assert.equal(part(B, rel).ok, false);
  });

  test('a part of several sessions is not split among them', () => {
    change({ 2: 'a and b' });
    second(A, [A, B]);
    change({ 8: 'a' });
    assert.deepEqual(part(A), { ok: false, why: 'joint', others: [B] });
  });

  test('a snapshot that is gone leaves the part untold', () => {
    change({ 2: 'a' });
    const record = second(B, [A]);
    change({ 8: 'b' });
    fs.rmSync(
      path.join(ledger.LEDGER_DIR, fs.readdirSync(ledger.LEDGER_DIR)[0], record.parts[0].to.snap),
    );
    assert.deepEqual(part(B), { ok: false, why: 'lost', others: [A] });
  });
});

describe('handing a file over', () => {
  test('a call that waited or never ran leaves no part behind', () => {
    change({ 2: 'a' });
    second(B, [A]);
    // The second session asked for the file, then the first one went on with it.
    assert.equal(ledger.handOver(REL, A).parts.length, 1);
    change({ 3: 'a more' });
    assert.deepEqual(ledger.holders(REL), [A]);
    ledger.handOver(REL, B);
    change({ 8: 'b' });
    assert.equal(part(A).content, lines({ 2: 'a', 3: 'a more' }));
    assert.equal(part(B).content, lines({ 8: 'b' }));
    const dir = path.join(
      ledger.LEDGER_DIR,
      fs.readdirSync(ledger.LEDGER_DIR).find((name) => name !== 'gate'),
    );
    // The copy the dropped part started from went with it.
    assert.equal(fs.readdirSync(dir).filter((name) => /^s\d+$/.test(name)).length, 1);
  });

  test('a change that was only seen afterwards ends the part at the content from before', () => {
    change({ 2: 'a' });
    second(B, [A]);
    change({ 8: 'b' });
    const before = path.join(base, 'copy');
    fs.copyFileSync(file(REL), before);
    change({ 5: 'script of a' });
    ledger.handOver(REL, A, { before });
    assert.equal(part(A).content, lines({ 2: 'a', 5: 'script of a' }));
    assert.equal(part(B).content, lines({ 8: 'b' }));
  });

  test('a change seen afterwards in a file that was as committed is all of who made it', () => {
    ledger.open(REL, B, [], file(REL));
    change({ 5: 'script of a' });
    ledger.handOverAll(A, [REL], { [REL]: ledger.AS_COMMITTED });
    assert.deepEqual(ledger.holders(REL), [A]);
    assert.equal(part(A).whole, true);
  });

  test('with nothing kept from before, the change stays in the part it was made in', () => {
    change({ 2: 'a' });
    second(B, [A]);
    change({ 8: 'b' });
    change({ 5: 'script of a' });
    ledger.handOverAll(A, [REL], { [REL]: null });
    assert.deepEqual(
      ledger.read(REL).parts.map((entry) => entry.by),
      [[A], [B, A]],
    );
    assert.deepEqual(part(B), { ok: false, why: 'joint', others: [A] });
    // What that session changes from here on is a part of its own again.
    ledger.handOverAll(A, [REL], { [REL]: null });
    assert.equal(ledger.read(REL).parts.length, 2);
    ledger.handOverAll(A, [REL]);
    ledger.handOverAll(A, [REL]);
    assert.deepEqual(
      ledger.read(REL).parts.map((entry) => entry.by),
      [[A], [B, A], [A]],
    );
  });
});

describe('after a commit', () => {
  const both = () => {
    change({ 2: 'a' });
    second(B, [A]);
    change({ 8: 'b' });
  };

  test('a commit of the whole file leaves one part that nobody owns, and who comes next takes it', () => {
    both();
    git('commit', '-q', '-am', 'both');
    assert.deepEqual(
      ledger.settle(REL).parts.map((entry) => [entry.by, entry.to]),
      [[[], null]],
    );
    assert.deepEqual(ledger.holders(REL), []);
    assert.equal(ledger.stillHolds(REL, [A]), false);
    assert.deepEqual(ledger.mixedFor(A), []);
    const dir = path.join(
      ledger.LEDGER_DIR,
      fs.readdirSync(ledger.LEDGER_DIR).find((name) => name !== 'gate'),
    );
    assert.deepEqual(fs.readdirSync(dir), ['record.json']);
    // Both sessions change the file again: no second opening is needed to tell them apart.
    ledger.handOver(REL, A);
    change({ 3: 'a2' });
    ledger.handOver(REL, B);
    change({ 9: 'b2' });
    assert.equal(part(A).content, lines({ 2: 'a', 3: 'a2', 8: 'b' }));
    assert.equal(part(B).content, lines({ 2: 'a', 8: 'b', 9: 'b2' }));
  });

  test('a change that nobody was seen making leaves the file as one without a ledger', () => {
    both();
    git('commit', '-q', '-am', 'both');
    ledger.settle(REL);
    change({ 5: 'by hand' });
    assert.deepEqual(ledger.onlyPart(REL, A), { ok: false, why: 'none' });
    assert.deepEqual(ledger.holders(REL), []);
    assert.equal(ledger.stillHolds(REL, [A]), true);
    assert.deepEqual(ledger.mixedFor(A), []);
    // Who comes to the file next takes what is in it.
    ledger.handOver(REL, B);
    assert.equal(part(B).whole, true);
  });

  test('a ledger nothing was written to for two weeks is dropped', () => {
    both();
    const dir = path.join(
      ledger.LEDGER_DIR,
      fs.readdirSync(ledger.LEDGER_DIR).find((name) => name !== 'gate'),
    );
    assert.deepEqual(ledger.ledgerFiles(Date.now() + 13 * 86_400_000), [REL]);
    assert.deepEqual(ledger.ledgerFiles(Date.now() + 15 * 86_400_000), []);
    assert.equal(fs.existsSync(dir), false);
  });

  test("the staged part of one session went in: the rest is the other one's", () => {
    both();
    const mine = ledger.onlyPart(REL, B);
    const staged = path.join(base, 'mine');
    fs.writeFileSync(staged, mine.content);
    const blob = hashFile(root, REL, staged, { write: true });
    ledger.noteStaged(REL, B, { blob, parts: mine.parts, current: mine.current });
    assert.equal(ledger.read(REL).staged[B].blob, blob);
    // What the session changes after its stage is a new part.
    change({ 9: 'b later' });
    assert.equal(commit(mine.content), blob);
    const settled = ledger.settle(REL);
    assert.deepEqual([settled.anchor, settled.staged], [blob, {}]);
    assert.deepEqual(ledger.holders(REL).sort(), [A, B]);
    assert.equal(part(B).content, lines({ 8: 'b', 9: 'b later' }));
    assert.equal(part(A).content, lines({ 2: 'a', 8: 'b' }));
    assert.equal(ledger.stillHolds(REL, [A]), true);
    change({ 9: 'line 9' });
    assert.deepEqual(ledger.holders(REL), [A]);
    assert.equal(ledger.stillHolds(REL, [B]), false);
    assert.equal(part(A).whole, true);
  });

  test('the file as it was at the hand-over went in: the parts up to there are done', () => {
    both();
    commit(lines({ 2: 'a' }));
    assert.deepEqual(ledger.holders(REL), [B]);
    assert.equal(ledger.read(REL).parts.length, 1);
    assert.equal(part(B).whole, true);
  });

  test('any other commit moves the anchor, and the parts are applied on top of it', () => {
    both();
    commit(lines({ 10: 'somebody else' }));
    assert.equal(part(A).content, lines({ 2: 'a', 10: 'somebody else' }));
    assert.equal(part(B).content, lines({ 8: 'b', 10: 'somebody else' }));
  });

  test('mixedFor lists the files that hold a part of another session', () => {
    assert.deepEqual(ledger.mixedFor(A), []);
    both();
    assert.deepEqual(ledger.mixedFor(A), [{ rel: REL, others: [B], staged: null }]);
    assert.deepEqual(ledger.mixedFor(B), [{ rel: REL, others: [A], staged: null }]);
    assert.deepEqual(ledger.mixedFor('cccccccc-0000-0000-0000-000000000000')[0].others, [A, B]);
    change({ 8: 'line 8' });
    assert.deepEqual(ledger.mixedFor(A), []);
    assert.equal(ledger.mixedFor(B).length, 1);
    assert.deepEqual(ledger.ledgerFiles(), [REL]);
  });
});
