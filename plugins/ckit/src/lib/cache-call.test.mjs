// Run: node --test src/lib/cache-call.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { cleanUp, ENV, file, home } from './cache-fixture.mjs';

const call = await import('./cache-call.mjs');
const { CATEGORY_IDS } = await import('./cache-scan.mjs');
const { evaluateCommand } = await import('./policy.mjs');

const NOW = Date.now();
const ID = 'abc123-0a1b2c';
const words = (text) => (text ? text.split(' ').map((word) => ({ text: word })) : []);
const dynamic = (text) => ({ text, dynamic: true });
const read = (text) => call.cacheCall(words(text));

after(cleanUp);
beforeEach(() => fs.rmSync(ENV.CLAUDE_KIT_STATE_DIR, { recursive: true, force: true }));

const item = (category, name, bytes, kind = 'dir') => ({
  category,
  path: path.join(home, '.cache', name),
  kind,
  bytes,
  stamp: { dev: 5, ino: 7 },
  lastUse: NOW - 5 * 86_400_000,
});
const ITEMS = [
  item('chrome-headless', 'scoped_dirAAAAAA', 3 * 1024 ** 2),
  item('claude-logs', 'one.jsonl', 2048, 'file'),
  item('chrome-headless', 'scoped_dirBBBBBB', 1024 ** 2),
];
function plan(fields = {}, id = ID) {
  const value = { version: 1, id, at: NOW - 60_000, expires: NOW + 29 * 60_000, items: ITEMS };
  file(call.planFile(id), { ...value, ...fields });
  return id;
}

describe('cacheCall', () => {
  test('no word is the report', () => {
    const found = read('');
    assert.deepEqual(
      [found.action, found.changes, found.dynamic, found.help],
      ['status', false, false, false],
    );
    assert.deepEqual([found.only, found.older, found.plan, found.words], [null, null, null, []]);
  });

  test('switches and values are read in both spellings', () => {
    const spaced = read('clean --only npx,claude-logs --older 7 --list');
    assert.deepEqual(
      [spaced.action, spaced.only, spaced.older, spaced.list, spaced.changes],
      ['clean', 'npx,claude-logs', '7', true, false],
    );
    const joined = read(`clean --plan=${ID} --yes`);
    assert.deepEqual([joined.plan, joined.yes, joined.changes], [ID, true, true]);
    assert.deepEqual([read('status --all --json').all, read('--json').json], [true, true]);
    assert.equal(read('-h').help, true);
  });

  test('only `clean --plan` changes anything', () => {
    assert.equal(read(`clean --plan ${ID}`).changes, true);
    assert.equal(read('clean').changes, false);
    assert.equal(read('clean --list').changes, false);
    assert.equal(read(`status --plan ${ID}`).changes, false);
    assert.equal(read(`--plan ${ID}`).changes, false);
  });

  test('a word built from a variable counts as a change wherever it could become one', () => {
    const change = (list) => call.cacheCall(list).changes;
    assert.equal(change([dynamic('$ACTION')]), true);
    assert.equal(change([{ text: 'clean' }, dynamic('$FLAGS')]), true);
    assert.equal(change([{ text: 'clean' }, { text: '--plan' }, dynamic('$ID')]), true);
    assert.equal(change([{ text: 'clean' }, { text: '--only' }, dynamic('$GROUP')]), true);
    assert.equal(change([dynamic('--plan=$ID')]), true);
    assert.equal(change([{ text: 'status' }, dynamic('$X')]), false);
  });

  test('what cannot be understood is noted, not guessed', () => {
    assert.equal(read('clean --force').unknown, '--force');
    assert.equal(read('clean --plan').missing, '--plan');
    assert.deepEqual(read('clean extra words').words, ['extra', 'words']);
  });
});

describe('wanted', () => {
  const error = (text) => call.wanted(read(text)).error;

  test('a valid call gives its groups and its number of days', () => {
    assert.deepEqual(call.wanted(read('clean --only npx,claude-logs --older 7')), {
      error: null,
      only: ['npx', 'claude-logs'],
      older: 7,
    });
    assert.deepEqual(call.wanted(read('')), { error: null, only: null, older: null });
    assert.equal(error(`clean --plan ${ID}`), null);
    assert.equal(error(`clean --plan ${ID} --yes`), null);
    assert.equal(error('status --all --json'), null);
  });

  test('a wrong value is refused with what is expected', () => {
    assert.match(error('clean --only npx,everything'), /--only takes names from: claude-versions,/);
    assert.match(error('clean --only ,'), /--only takes names/);
    for (const days of ['0', '-3', '1.5', 'soon', ''])
      assert.match(call.wanted({ ...read('clean'), older: days }).error, /whole number of days/);
    assert.match(error('clean --plan ../../etc'), /--plan takes the id/);
    assert.match(error('clean --force'), /unknown option --force/);
    assert.match(error('clean --older'), /--older needs a value/);
    assert.match(error('purge'), /unknown action "purge"/);
    assert.match(error('clean now'), /unexpected word "now"/);
  });

  test('an option of the other form is refused', () => {
    assert.match(error('status --list'), /--list belongs to `ckit cache clean`/);
    assert.match(error(`--plan ${ID}`), /--plan belongs to/);
    assert.match(error('--yes'), /--yes belongs to/);
    assert.match(error('clean --all'), /--all does not go with a dry run/);
    assert.match(error('clean --yes'), /--yes does not go with a dry run/);
    assert.match(error(`clean --plan ${ID} --only npx`), /--only does not go with --plan/);
    assert.match(error(`clean --plan ${ID} --older 3`), /--older does not go with --plan/);
  });

  test('the groups are the ones the scan knows', () => {
    assert.deepEqual(call.CATEGORIES, CATEGORY_IDS);
    assert.deepEqual(Object.keys(call.NAMES), CATEGORY_IDS);
  });
});

describe('readPlan', () => {
  test('a list is read with its sums counted from its items', () => {
    const found = call.readPlan(plan(), NOW);
    assert.equal(found.ok, true);
    assert.deepEqual([found.items, found.bytes], [3, 4 * 1024 ** 2 + 2048]);
    assert.deepEqual(found.parts, [
      { category: 'claude-logs', items: 1, bytes: 2048 },
      { category: 'chrome-headless', items: 2, bytes: 4 * 1024 ** 2 },
    ]);
    assert.match(found.sha256, /^[0-9a-f]{64}$/);
    const text = fs.readFileSync(call.planFile(ID), 'utf8');
    fs.writeFileSync(call.planFile(ID), text.replace('scoped_dirAAAAAA', 'scoped_dirCCCCCC'));
    assert.notEqual(call.readPlan(ID, NOW).sha256, found.sha256);
  });

  test('a list that is missing, old or from the future is not used', () => {
    assert.match(call.readPlan(ID, NOW).why, /no list with this id/);
    assert.match(call.readPlan('../../x', NOW).why, /not the id of a list/);
    assert.match(call.readPlan(plan({ expires: NOW - 1 }), NOW).why, /older than 30 minutes/);
    assert.match(call.readPlan(plan({ at: NOW + 60_000 }), NOW).why, /older than 30 minutes/);
    const long = { at: NOW, expires: NOW + 3 * 3_600_000 };
    assert.match(call.readPlan(plan(long), NOW).why, /older than 30 minutes/);
  });

  test('a list of another form is not read', () => {
    const bad = (fields) => call.readPlan(plan(fields), NOW).why;
    assert.match(bad({ version: 2 }), /cannot be read/);
    assert.match(bad({ id: 'zzz999-ffffff' }), /cannot be read/);
    assert.match(bad({ items: [] }), /cannot be read/);
    assert.match(bad({ items: 'all' }), /cannot be read/);
    for (const fields of [
      { category: 'transcripts' },
      { path: 'relative/path' },
      { kind: 'link' },
      { bytes: -1 },
      { bytes: '9' },
      { stamp: { dev: 1 } },
      { stamp: null },
    ])
      assert.match(bad({ items: [{ ...ITEMS[0], ...fields }] }), /cannot be read/);
    file(call.planFile(ID), '{"version":1,');
    assert.match(call.readPlan(ID, NOW).why, /cannot be read/);
  });
});

describe('cacheVerdict', () => {
  const verdict = (text) => call.cacheVerdict(read(text), { now: NOW });

  test('looking, a dry run and help need nobody', () => {
    for (const text of ['', 'status --all', 'clean', 'clean --only npx --older 3 --list'])
      assert.equal(verdict(text), null);
    assert.equal(verdict(`clean --plan ${ID} --help`), null);
  });

  test('removing asks the user with the numbers of exactly this list', () => {
    plan();
    const found = verdict(`clean --plan ${ID}`);
    assert.equal(found.decision, 'ask');
    assert.equal(
      found.reason,
      `cache clean: plan ${ID} deletes 3 leftover items (4.0M) from this machine for good: 1 MCP log (2K), 2 headless Chrome folders (4.0M). Nothing of it can be restored. \`ckit cache clean\` printed the list; the command checks every item again and skips what is in use by then.`,
    );
    assert.equal(found.reason.includes('\n'), false);
  });

  test('a list the guard cannot use is refused, with the way to a new one', () => {
    const missing = verdict(`clean --plan ${ID}`);
    assert.equal(missing.decision, 'deny');
    assert.match(missing.reason, /no list with this id.*`ckit cache clean` makes a new list\.$/);
    plan({ expires: NOW - 1 });
    assert.match(verdict(`clean --plan ${ID}`).reason, /older than 30 minutes/);
    assert.equal(verdict('clean --plan not-an-id').decision, 'deny');
  });

  test('--yes is the word of the user and is refused from Claude', () => {
    plan();
    const found = verdict(`clean --plan ${ID} --yes`);
    assert.equal(found.decision, 'deny');
    assert.match(found.reason, /`--yes` is the word of the user/);
  });

  test('a word built from a variable is refused', () => {
    plan();
    const found = call.cacheVerdict(
      call.cacheCall([{ text: 'clean' }, { text: '--plan' }, dynamic('$ID')]),
      { now: NOW },
    );
    assert.deepEqual(
      [found.decision, /write the command literally/.test(found.reason)],
      ['deny', true],
    );
  });

  test('the fallback pattern catches the removing call and no other', () => {
    assert.equal(call.CACHE_CHANGE.test(`ckit cache clean --plan ${ID}`), true);
    assert.equal(call.CACHE_CHANGE.test(`node bin/ckit cache clean --yes --plan=${ID}`), true);
    assert.equal(call.CACHE_CHANGE.test('ckit cache clean --list'), false);
    assert.equal(call.CACHE_CHANGE.test('ckit cache'), false);
  });
});

describe('the guard asks through the policy', () => {
  const judge = (command) => evaluateCommand(command, { cwd: home });

  test('a removing call is an `ask` that needs consent, a dry run is free', () => {
    plan();
    const found = judge(`ckit cache clean --plan ${ID}`);
    assert.deepEqual([found.decision, found.consent], ['ask', true]);
    assert.match(found.reason, /^cache clean: plan abc123-0a1b2c deletes 3 leftover items/);
    assert.equal(judge('ckit cache clean --older 3').decision ?? null, null);
    assert.equal(judge('ckit cache --all').decision ?? null, null);
  });

  test('variables, --yes and an unknown list are refused', () => {
    plan();
    assert.equal(judge('ckit cache clean --plan "$ID"').decision, 'deny');
    assert.equal(judge(`ckit cache clean --plan ${ID} --yes`).decision, 'deny');
    assert.equal(judge('ckit cache clean --plan zzz999-ffffff').decision, 'deny');
  });
});

describe('the note that the user was asked', () => {
  const ask = () => call.cacheVerdict(read(`clean --plan ${ID}`), { now: NOW }).reason;

  test('the question for a list leaves a note for that list as it is', () => {
    plan();
    assert.equal(call.noteAsked(ask(), 'session-1', NOW), true);
    const { sha256 } = call.readPlan(ID, NOW);
    assert.equal(call.askedFor(ID, sha256, NOW + 1000), true);
    const note = JSON.parse(fs.readFileSync(path.join(call.ASKED_DIR, `${ID}.json`), 'utf8'));
    assert.deepEqual(note, { plan: ID, sha256, session: 'session-1', at: NOW });
    assert.equal(fs.statSync(path.join(call.ASKED_DIR, `${ID}.json`)).mode & 0o077, 0);
  });

  test('the question may stand on a line of its own after another one', () => {
    plan();
    assert.equal(call.noteAsked(`install-guard: something else\n${ask()}`, null, NOW), true);
  });

  test('no note for another text, a quoted question or a changed list', () => {
    plan();
    const question = ask();
    assert.equal(call.noteAsked('herdr profile: this writes settings', null, NOW), false);
    assert.equal(call.noteAsked(`git: the message says "${question}"`, null, NOW), false);
    assert.equal(call.noteAsked(question.replace('3 leftover', '1 leftover'), null, NOW), false);
    assert.equal(call.noteAsked(question.slice(0, 80), null, NOW), false);
    plan({ items: ITEMS.slice(0, 1) });
    assert.equal(call.noteAsked(question, null, NOW), false);
    assert.equal(call.noteAsked(undefined, null, NOW), false);
    assert.equal(fs.existsSync(call.ASKED_DIR), false);
  });

  test('a note counts for the same list only, and not for long', () => {
    plan();
    call.noteAsked(ask(), null, NOW);
    const { sha256 } = call.readPlan(ID, NOW);
    assert.equal(call.askedFor(ID, 'f'.repeat(64), NOW), false);
    assert.equal(call.askedFor('zzz999-ffffff', sha256, NOW), false);
    assert.equal(call.askedFor(ID, sha256, NOW + call.PLAN_TTL_MS), false);
    assert.equal(call.askedFor(ID, sha256, NOW - 1), false);
    call.forgetAsked(ID);
    assert.equal(call.askedFor(ID, sha256, NOW), false);
    call.forgetAsked(ID);
  });
});

describe('tally', () => {
  test('the groups come in their fixed order, empty ones left out', () => {
    assert.deepEqual(call.tally([]), { items: 0, bytes: 0, parts: [] });
    assert.equal(
      call.partsText(call.tally(ITEMS).parts),
      '1 MCP log (2K), 2 headless Chrome folders (4.0M)',
    );
    assert.equal(call.count(1, ['copy', 'copies']), '1 copy');
  });
});
