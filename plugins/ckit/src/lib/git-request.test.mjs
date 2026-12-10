// Run: node --test src/lib/git-request.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-git-request-')));
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.ckit-state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.ckit-config');
const { sessionDir } = await import('./manifest.mjs');
const { asksForGit, clearRequest, noteCleared, noteRequest, readRequest, settleTurn } =
  await import('./git-request.mjs');
const {
  clearHead,
  filler,
  interrupted,
  notified,
  planHead,
  queued,
  toolResult,
  typed,
  writeTranscript,
} = await import('./transcript-fixture.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const words = (prompt, extra) => asksForGit(prompt, extra).words.sort();
const HOUR = 3_600_000;

describe('asksForGit', () => {
  test('finds the git words of a request, inflected ones too', () => {
    assert.deepEqual(words('commit và push giúp tôi'), ['commit', 'push']);
    assert.deepEqual(words('Please run `git status`.'), ['git']);
    assert.deepEqual(words('Merged PRs, committing now; rebase (branches) later'), [
      'branches',
      'committing',
      'merged',
      'prs',
      'rebase',
    ]);
    assert.deepEqual(words('add/commit/push'), ['commit', 'push']);
    assert.deepEqual(words('tạo MR rồi cherry-pick, squash, amend, stash, pull'), [
      'amend',
      'cherry-pick',
      'mr',
      'pull',
      'squash',
      'stash',
    ]);
  });

  test('reads Vietnamese words in both Unicode forms', () => {
    assert.deepEqual(words('đẩy lên nhánh feat/login'), ['nhánh', 'đẩy']);
    assert.deepEqual(words('đẩy lên nhánh feat/login'.normalize('NFD')), ['nhánh', 'đẩy']);
    assert.deepEqual(words('ĐẨY LÊN'), ['đẩy']);
  });

  test('words that only contain a git word, and everyday web words, do not count', () => {
    assert.deepEqual(words('sửa trang checkout rồi fetch lại dữ liệu'), []);
    assert.deepEqual(words('a legit commitment to digital mergers on github and gitlab'), []);
    assert.deepEqual(words('pushy pulley rebased_at branching'), []);
  });

  test('file names, dotted keys and paths name things, not operations', () => {
    assert.deepEqual(words('xem .gitignore, policy.git và commit.ts'), []);
    assert.deepEqual(words('src/lib/git-facts.mjs has a bug'), []);
    assert.deepEqual(words('open ~/git/notes and ./push'), []);
    assert.deepEqual(words('see https://example.com/team/app/pull/12'), []);
  });

  test('a negated word does not count; one asked for elsewhere in the message still does', () => {
    assert.deepEqual(asksForGit('đừng commit'), {
      words: [],
      negated: ['commit'],
      machine: false,
    });
    assert.deepEqual(words("don't push yet"), []);
    assert.deepEqual(words('Don’t push yet'), []);
    assert.deepEqual(words('do not commit or push'), []);
    assert.deepEqual(words('chưa cần push, không được merge'), []);
    assert.deepEqual(words("it didn't commit anything"), []);
    assert.deepEqual(asksForGit('commit đi, đừng push'), {
      words: ['commit'],
      negated: ['push'],
      machine: false,
    });
    assert.deepEqual(asksForGit('đừng push. Sau đó push').negated, []);
  });

  test('a negation in an earlier clause, or far before, does not reach the word', () => {
    assert.deepEqual(words('Không, cứ push đi'), ['push']);
    assert.deepEqual(words('no, commit it'), ['commit']);
    assert.deepEqual(words('không cần hỏi lại nữa đâu cứ commit'), ['commit']);
  });

  test('extra words of the config count, a slash command included', () => {
    assert.deepEqual(words('/ship'), []);
    assert.deepEqual(words('/ship', ['ship']), ['ship']);
    assert.deepEqual(words('Ship it', ['SHIP', 'two words', 7, '']), ['ship']);
    assert.deepEqual(words('shipping', ['ship']), []);
    assert.deepEqual(words('lên code đi', ['c++', 'code']), ['code']);
  });

  test('a message a program wrote is marked as such', () => {
    const notice = '<task-notification>\n<summary>commit done</summary>\n</task-notification>';
    assert.deepEqual(asksForGit(notice), { words: [], negated: [], machine: true });
    assert.equal(asksForGit('  <system-reminder>push</system-reminder>').machine, true);
    assert.equal(asksForGit('a < b, then commit').machine, false);
  });

  test('anything that is not text asks for nothing', () => {
    assert.deepEqual(words(undefined), []);
    assert.deepEqual(words({ text: 'commit' }), []);
  });
});

describe('the request marker of a session', () => {
  const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
  const file = path.join(sessionDir(ID), 'git-request.json');

  test('nothing is known before the first message', () => {
    assert.deepEqual(readRequest(ID), { requested: false, words: [], known: false });
    clearRequest(ID);
    assert.equal(fs.existsSync(file), false);
  });

  test('a session id that is not one writes and reads nothing', () => {
    assert.equal(noteRequest('../../x', 'commit'), null);
    assert.deepEqual(readRequest('nope'), { requested: false, words: [], known: false });
  });

  test('a request is recorded with its words, never with the message', () => {
    noteRequest(ID, 'commit this secret-sauce change and push', { now: 1000 });
    assert.deepEqual(readRequest(ID, { now: 2000 }), {
      requested: true,
      words: ['commit', 'push'],
      known: true,
    });
    assert.equal(fs.readFileSync(file, 'utf8').includes('secret'), false);
  });

  test('a message of a program keeps the marker as it is', () => {
    assert.equal(noteRequest(ID, '<task-notification>done</task-notification>').machine, true);
    assert.equal(readRequest(ID, { now: 2000 }).requested, true);
  });

  test('the next message of the user replaces it', () => {
    noteRequest(ID, 'now fix the layout', { now: 3000 });
    assert.deepEqual(readRequest(ID, { now: 3000 }), { requested: false, words: [], known: true });
  });

  test('the end of the turn clears it, in place', () => {
    noteRequest(ID, 'git push', { now: 4000 });
    const old = new Date(Date.now() - 48 * HOUR);
    fs.utimesSync(sessionDir(ID), old, old);
    // Compared with what the file system kept: older Node versions round the time they set.
    const kept = fs.statSync(sessionDir(ID)).mtimeMs;
    assert.ok(Math.abs(kept - old.getTime()) < 1000);
    clearRequest(ID, 5000);
    assert.deepEqual(readRequest(ID, { now: 5000 }), { requested: false, words: [], known: true });
    assert.equal(fs.statSync(sessionDir(ID)).mtimeMs, kept);
  });

  test('a request counts only in the turn of its own message', () => {
    noteRequest(ID, 'commit and push', { now: 6000, promptId: 'prompt-1' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).promptId, 'prompt-1');
    assert.equal(readRequest(ID, { now: 6000, promptId: 'prompt-1' }).requested, true);
    // The turn that a finished job or a schedule starts, and a call that names no turn.
    assert.deepEqual(readRequest(ID, { now: 6000, promptId: 'prompt-2' }), {
      requested: false,
      words: ['commit', 'push'],
      known: true,
    });
    assert.equal(readRequest(ID, { now: 6000 }).requested, false);
  });

  test('a marker without a prompt id counts in any turn', () => {
    noteRequest(ID, 'commit', { now: 7000, promptId: '' });
    assert.equal('promptId' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
    assert.equal(readRequest(ID, { now: 7000, promptId: 'prompt-9' }).requested, true);
    assert.equal(readRequest(ID, { now: 7000 }).requested, true);
  });

  test('a request older than half a day no longer counts', () => {
    noteRequest(ID, 'commit', { now: 0 });
    assert.equal(readRequest(ID, { now: 12 * HOUR }).requested, true);
    assert.equal(readRequest(ID, { now: 12 * HOUR + 1 }).requested, false);
  });

  test('a marker that cannot be read counts as no request', () => {
    fs.writeFileSync(file, '{"requested": tr');
    assert.deepEqual(readRequest(ID), { requested: false, words: [], known: true });
    fs.writeFileSync(file, '{"requested":"yes","words":"commit","at":1}');
    assert.deepEqual(readRequest(ID, { now: 2 }), { requested: false, words: [], known: true });
  });
});

describe('a turn that goes on under another prompt id', () => {
  const transcripts = path.join(root, 'transcripts');
  const fileOf = (id) => path.join(transcripts, `${id}.jsonl`);
  const markOf = (id) =>
    JSON.parse(fs.readFileSync(path.join(sessionDir(id), 'git-request.json'), 'utf8'));
  let sessions = 0;
  const session = () => `bbbbbbbb-0000-4000-8000-${String(++sessions).padStart(12, '0')}`;
  // What the guard reads for a git write of the turn `promptId`.
  const read = (id, promptId, options = {}) =>
    readRequest(id, { now: 2000, promptId, transcriptPath: fileOf(id), ...options });
  // A session whose turn `p1` began with `prompt`, and what its transcript holds since.
  const running = (prompt, records) => {
    const id = session();
    noteRequest(id, prompt, { now: 1000, promptId: 'p1' });
    writeTranscript(fileOf(id), [typed('p1', prompt), toolResult('p1'), ...records]);
    return id;
  };

  test('the prompt hook, called again under the id of the running turn, adds to it', () => {
    const id = session();
    noteRequest(id, 'commit when done', { now: 1000, promptId: 'p1' });
    noteRequest(id, 'sửa footer trước', { now: 1100, promptId: 'p1' });
    assert.deepEqual(markOf(id), { requested: true, words: ['commit'], at: 1100, promptId: 'p1' });
    noteRequest(id, 'rồi push luôn', { now: 1200, promptId: 'p1' });
    assert.deepEqual(markOf(id).words, ['commit', 'push']);
    noteRequest(id, 'đừng commit nữa', { now: 1300, promptId: 'p1' });
    assert.deepEqual(markOf(id), { requested: false, words: [], at: 1300, promptId: 'p1' });
  });

  test('under another id, or without one, the hook replaces the mark as before', () => {
    const id = session();
    noteRequest(id, 'commit', { now: 1000, promptId: 'p1' });
    noteRequest(id, 'fix the layout', { now: 1100, promptId: 'p2' });
    assert.deepEqual(markOf(id), { requested: false, words: [], at: 1100, promptId: 'p2' });
    noteRequest(id, 'commit', { now: 1200, promptId: '' });
    noteRequest(id, 'fix the layout', { now: 1300, promptId: '' });
    assert.deepEqual(markOf(id), { requested: false, words: [], at: 1300 });
    // What was asked half a day ago is not added to either.
    noteRequest(id, 'commit', { now: 0, promptId: 'p3' });
    noteRequest(id, 'fix the layout', { now: 12 * HOUR + 1, promptId: 'p3' });
    assert.equal(markOf(id).requested, false);
  });

  test('a message typed while Claude works can ask for git', () => {
    const id = running('fix the footer', [
      queued('p2', 'làm xong tự commit, tự push'),
      toolResult('p2'),
    ]);
    assert.deepEqual(read(id, 'p2'), { requested: true, words: ['commit', 'push'], known: true });
    assert.deepEqual(markOf(id), {
      requested: true,
      words: ['commit', 'push'],
      at: 2000,
      promptId: 'p2',
    });
    assert.equal(read(id, 'p1').requested, false);
  });

  test('one that names no git keeps what the turn was asked for, unless it rules git out', () => {
    const kept = running('commit when done', [queued('p2', 'sửa cả footer')]);
    assert.deepEqual(read(kept, 'p2'), { requested: true, words: ['commit'], known: true });
    const more = running('commit when done', [queued('p2', 'rồi push')]);
    assert.deepEqual(read(more, 'p2').words, ['commit', 'push']);
    const taken = running('commit when done', [queued('p2', 'đừng commit nữa')]);
    assert.deepEqual(read(taken, 'p2'), { requested: false, words: [], known: true });
    // A message that starts with a tag reads as a program's: it neither asks nor rules out.
    const pasted = '<pasted_content>do not commit</pasted_content>';
    assert.equal(read(running('commit when done', [queued('p2', pasted)]), 'p2').requested, true);
    assert.equal(read(running('fix the footer', [queued('p2', pasted)]), 'p2').requested, false);
  });

  test('the words of the config count in the transcript as well', () => {
    const id = running('fix the footer', [queued('p2', '/ship')]);
    assert.equal(read(id, 'p2', { extraWords: ['ship'] }).requested, true);
    assert.equal(read(running('fix the footer', [queued('p2', '/ship')]), 'p2').requested, false);
  });

  test('nothing carries over an interrupt, into a new turn, or from an unknown turn', () => {
    const stopped = running('commit when done', [interrupted('p1'), queued('p2', 'sửa footer')]);
    assert.equal(read(stopped, 'p2').requested, false);
    const idle = running('commit when done', [typed('p2', 'sửa footer')]);
    assert.equal(read(idle, 'p2').requested, false);
    const other = session();
    noteRequest(other, 'commit when done', { now: 1000, promptId: 'p1' });
    writeTranscript(fileOf(other), [toolResult('p8'), queued('p2', 'sửa footer')]);
    assert.equal(read(other, 'p2').requested, false);
    const stale = running('commit when done', [queued('p2', 'sửa footer')]);
    assert.equal(read(stale, 'p2', { now: 1000 + 12 * HOUR + 1 }).requested, false);
  });

  test('two messages in a row add up, and only the id of the last one is the turn', () => {
    const both = [queued('p2', 'commit when done'), queued('p3', 'sửa cả header')];
    assert.deepEqual(read(running('fix the footer', both), 'p3'), {
      requested: true,
      words: ['commit'],
      known: true,
    });
    assert.equal(read(running('fix the footer', both), 'p2').requested, false);
  });

  test('a turn that a program starts is not asked for git, and is read once', () => {
    const id = running('commit when done', [notified('p2')]);
    assert.deepEqual(read(id, 'p2'), { requested: false, words: [], known: true });
    assert.deepEqual(markOf(id), { requested: false, words: [], at: 2000, promptId: 'p2' });
    writeTranscript(fileOf(id), [toolResult('p1'), queued('p2', 'commit')]);
    assert.equal(read(id, 'p2').requested, false);
    // A prompt that is nowhere in the transcript counts the same way.
    const lost = running('commit when done', []);
    assert.equal(read(lost, 'p7').requested, false);
    assert.equal(markOf(lost).promptId, 'p7');
  });

  test('the end of a turn is noted under its id: the transcript does not bring it back', () => {
    const settled = running('fix the footer', [queued('p2', 'commit when done')]);
    assert.equal(read(settled, 'p2').requested, true);
    clearRequest(settled, 2100);
    assert.deepEqual(markOf(settled), { requested: false, words: [], at: 2100, promptId: 'p2' });
    assert.equal(read(settled, 'p2').requested, false);
    // A stop names its turn, also when no tool call of that turn was judged before.
    const unseen = running('fix the footer', [queued('p2', 'commit when done')]);
    clearRequest(unseen, 2100, 'p2');
    assert.equal(read(unseen, 'p2').requested, false);
  });

  test('a prompt far back is found by the guard, not by the prompt hook', () => {
    const id = running('fix the footer', [queued('p2', 'commit when done'), filler(300 * 1024)]);
    settleTurn(id, { now: 2000, promptId: 'p2', transcriptPath: fileOf(id), deep: false });
    assert.equal(markOf(id).promptId, 'p1');
    assert.equal(read(id, 'p2').requested, true);
  });

  test('without a transcript the mark stays as the prompt hook left it', () => {
    const id = session();
    noteRequest(id, 'commit', { now: 1000, promptId: 'p1' });
    const before = markOf(id);
    assert.equal(read(id, 'p2').requested, false);
    assert.equal(read(id, 'p2', { transcriptPath: 7 }).requested, false);
    settleTurn(id, { now: 2000, promptId: 'p2' });
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(fileOf(id), '');
    assert.equal(read(id, 'p2').requested, false);
    assert.deepEqual(markOf(id), before);
    assert.equal(read(id, 'p1').requested, true);
    // A session the prompt hook never saw gets no mark from a transcript either.
    const unseen = session();
    writeTranscript(fileOf(unseen), [queued('p2', 'commit')]);
    assert.deepEqual(read(unseen, 'p2'), { requested: false, words: [], known: false });
  });
});

describe('a plan approved with a clear', () => {
  const transcripts = path.join(root, 'plans');
  const fileOf = (id) => path.join(transcripts, `${id}.jsonl`);
  const markOf = (id) =>
    JSON.parse(fs.readFileSync(path.join(sessionDir(id), 'git-request.json'), 'utf8'));
  let sessions = 0;
  const session = () => `cccccccc-0000-4000-8000-${String(++sessions).padStart(12, '0')}`;
  const read = (id, promptId = null, options = {}) =>
    readRequest(id, { now: 2000, promptId, transcriptPath: fileOf(id), ...options });
  // The session that made the plan: its turn `po` began with `prompt`.
  const planned = (prompt, records, now = 1000) => {
    const id = session();
    noteRequest(id, prompt, { now, promptId: 'po' });
    writeTranscript(fileOf(id), [typed('po', prompt), toolResult('po'), ...records]);
    return id;
  };
  // How that turn ends when the plan is approved with a clear: no stop hook runs.
  const approved = [toolResult('po'), interrupted('po')];
  // The session Claude Code opens for the plan: its start hook ran, then the plan came by itself.
  const opened = (from, records = [toolResult(null)]) => {
    const id = session();
    noteCleared(id, 1500);
    writeTranscript(fileOf(id), [...planHead(from), ...records]);
    return id;
  };

  test('the session that the plan opens takes over what the planning turn was asked for', () => {
    const id = opened(planned('plan the footer, then commit and push', approved));
    assert.deepEqual(markOf(id), { requested: false, words: [], at: 1500, from: 'clear' });
    assert.deepEqual(read(id), { requested: true, words: ['commit', 'push'], known: true });
    assert.deepEqual(markOf(id), {
      requested: true,
      words: ['commit', 'push'],
      at: 2000,
      inherited: true,
    });
    // Only in the turn of the plan, which has no prompt id, and until that turn ends.
    assert.equal(readRequest(id, { now: 2000, promptId: 'px' }).requested, false);
    clearRequest(id, 2100);
    assert.equal(read(id).requested, false);
  });

  test('a message typed while the plan was made counts as well', () => {
    const during = [queued('pq', 'làm xong commit và push'), toolResult('pq'), interrupted('pq')];
    assert.equal(read(opened(planned('plan the footer', during))).requested, true);
    const ruled = [queued('pq', 'đừng commit'), toolResult('pq'), interrupted('pq')];
    assert.equal(read(opened(planned('plan it, then commit', ruled))).requested, false);
  });

  test('nothing is taken over from another turn, an old request or a plan that asked none', () => {
    const later = [interrupted('po'), typed('pz', 'look at the header'), interrupted('pz')];
    assert.equal(read(opened(planned('plan it, then commit', later))).requested, false);
    const old = opened(planned('plan it, then commit', approved, 0));
    assert.equal(read(old, null, { now: 12 * HOUR + 1 }).requested, false);
    const plain = opened(planned('plan the footer', approved));
    assert.deepEqual(read(plain), { requested: false, words: [], known: true });
    assert.deepEqual(markOf(plain), { requested: false, words: [], at: 2000 });
    // The planning session has no transcript beside the new one, or no mark.
    const from = planned('plan it, then commit', approved);
    fs.rmSync(fileOf(from));
    assert.equal(read(opened(from)).requested, false);
    const unseen = session();
    writeTranscript(fileOf(unseen), [typed('po', 'commit'), interrupted('po')]);
    assert.equal(read(opened(unseen)).requested, false);
  });

  test('a session cleared by hand, or one that names no session, takes over nothing', () => {
    const from = planned('plan it, then commit and push', approved);
    const byHand = session();
    noteCleared(byHand, 1500);
    writeTranscript(fileOf(byHand), clearHead(from));
    assert.equal(read(byHand).requested, false);
    assert.deepEqual(markOf(byHand), { requested: false, words: [], at: 2000 });
    const outside = opened('../x');
    assert.equal(read(outside).requested, false);
    assert.equal('from' in markOf(outside), false);
  });

  test('the wait ends when the turn does, and goes on while no prompt is written', () => {
    const from = planned('plan it, then commit and push', approved);
    const stopped = opened(from);
    clearRequest(stopped, 1600);
    assert.equal(read(stopped).requested, false);
    const early = session();
    noteCleared(early, 1500);
    writeTranscript(fileOf(early), planHead(from).slice(0, 2));
    assert.equal(read(early).requested, false);
    assert.equal(markOf(early).from, 'clear');
    writeTranscript(fileOf(early), planHead(from));
    assert.equal(read(early).requested, true);
  });

  test('a turn that a program starts takes the request back', () => {
    const id = opened(planned('plan it, then commit and push', approved));
    assert.equal(read(id).requested, true);
    writeTranscript(fileOf(id), [...planHead('x'), toolResult(null), notified('pr')]);
    assert.equal(read(id, 'pr').requested, false);
    assert.deepEqual(markOf(id), { requested: false, words: [], at: 2000, promptId: 'pr' });
  });

  test('a message typed while the plan is carried out adds to it', () => {
    const from = planned('plan it, then commit and push', approved);
    const typedInto = opened(from, [toolResult(null), queued('pq', 'sửa cả footer')]);
    assert.deepEqual(read(typedInto, 'pq').words, ['commit', 'push']);
    assert.deepEqual(markOf(typedInto), {
      requested: true,
      words: ['commit', 'push'],
      at: 2000,
      promptId: 'pq',
    });
    // The prompt hook, when it runs for such a message, has no id to give.
    const hooked = opened(from);
    assert.equal(read(hooked).requested, true);
    noteRequest(hooked, 'sửa cả footer', { now: 2100 });
    assert.deepEqual(markOf(hooked), {
      requested: true,
      words: ['commit', 'push'],
      at: 2100,
      inherited: true,
    });
    noteRequest(hooked, 'đừng push', { now: 2200 });
    assert.equal(read(hooked, null, { now: 2200 }).requested, false);
  });

  test('a plan made while another plan is carried out takes over from that session', () => {
    const first = opened(planned('plan it, then commit and push', approved));
    assert.equal(read(first).requested, true);
    writeTranscript(fileOf(first), [...planHead('x'), toolResult(null), interrupted(null)]);
    assert.equal(read(opened(first)).requested, true);
    // Without the transcript of that session nothing tells which turn it stopped in.
    fs.rmSync(fileOf(first));
    assert.equal(read(opened(first)).requested, false);
  });
});

describe('a call judged for another clone', () => {
  test('reads the request the session noted where it started', () => {
    const id = 'eeeeeeee-0000-0000-0000-000000000000';
    noteRequest(id, 'commit and push', { promptId: 'prompt-9' });
    const clone = path.join(root, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    const url = new URL('./git-request.mjs', import.meta.url).href;
    const code = `const { readRequest } = await import(${JSON.stringify(url)});
      console.log(JSON.stringify(readRequest(${JSON.stringify(id)}, { promptId: 'prompt-9' })));`;
    const read = (from) => {
      const env = { ...process.env, CLAUDE_KIT_ROOT: clone, CLAUDE_KIT_AWAY_FROM: from };
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        encoding: 'utf8',
        env,
      });
      return JSON.parse(run.stdout);
    };
    assert.deepEqual(read(root), { requested: true, words: ['commit', 'push'], known: true });
    // A session that started in the clone itself has no mark there.
    assert.deepEqual(read(''), { requested: false, words: [], known: false });
  });
});
