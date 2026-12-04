// Run: node --test src/lib/shell.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseShell, ShellParseError } from './shell.mjs';

const texts = (command) => command.argv.map((word) => word.text);
const programs = (source) => parseShell(source).map((command) => command.argv[0]?.text);

describe('a heredoc inside $( )', () => {
  test('a message with a single quote in it is read', () => {
    const [cat, git] = parseShell(
      "git commit -m \"$(cat <<'EOF'\nfix: doesn't crash\nEOF\n)\" -- src/a.ts",
    );
    assert.deepEqual(texts(cat), ['cat']);
    assert.deepEqual(cat.heredocs, ["fix: doesn't crash"]);
    assert.deepEqual(texts(git).slice(0, 3), ['git', 'commit', '-m']);
    assert.equal(git.argv[3].dynamic, true);
    assert.deepEqual(texts(git).slice(4), ['--', 'src/a.ts']);
  });

  test('quotes and parentheses in the body do not count', () => {
    for (const body of ['1) first', 'say "hi', "it's (odd", 'a ) b ( c', '`tick'])
      assert.deepEqual(programs(`echo "$(cat <<'EOF'\n${body}\nEOF\n)" && ls`), [
        'cat',
        'echo',
        'ls',
      ]);
  });

  test('the words after the closing parenthesis are still read', () => {
    const commands = parseShell("x=$(cat <<'EOF'\ndon't\nEOF\n); git push origin main");
    assert.deepEqual(texts(commands.at(-1)), ['git', 'push', 'origin', 'main']);
  });

  test('a delimiter may be bare, double-quoted or escaped', () => {
    for (const delimiter of ['EOF', '"EOF"', '\\EOF', "'END OF TEXT'"]) {
      const end = delimiter.replace(/["'\\]/g, '');
      assert.deepEqual(programs(`echo "$(cat <<${delimiter}\nit's\n${end}\n)"; ls`), [
        'cat',
        'echo',
        'ls',
      ]);
    }
  });

  test('<<- takes a delimiter behind tabs', () => {
    assert.deepEqual(programs("echo \"$(cat <<-'EOF'\n\tit's\n\tEOF\n)\"; ls"), [
      'cat',
      'echo',
      'ls',
    ]);
  });

  test('two heredocs on one line are skipped in order', () => {
    const source = "echo \"$(cat <<'A' <<'B'\nit's a\nA\n(b\nB\n)\"; ls";
    assert.deepEqual(programs(source), ['cat', 'echo', 'ls']);
  });

  test('a command in the body of an unquoted heredoc is still found', () => {
    assert.deepEqual(programs('echo "$(cat <<EOF\n$(git push)\nEOF\n)"'), ['cat', 'git', 'echo']);
  });

  test('a here-string and a shift are not heredocs', () => {
    assert.deepEqual(programs('echo "$(cat <<<"a b")"; ls'), ['cat', 'echo', 'ls']);
    assert.deepEqual(programs('echo $((1 << 2))\nls'), ['echo', 'ls']);
  });

  test('a body that never ends leaves the parenthesis open', () => {
    assert.throws(() => parseShell('echo "$(cat <<\'EOF\'\ntext\n)"'), ShellParseError);
    assert.throws(() => parseShell('echo "$(cat <<\'EOF\'\ntext\nEOF)"'), ShellParseError);
  });

  test('a heredoc inside <( ) is skipped the same way', () => {
    assert.deepEqual(programs("diff <(cat <<'EOF'\nit's\nEOF\n) other.txt; ls"), [
      'cat',
      'diff',
      'ls',
    ]);
  });
});

describe('how commands are joined', () => {
  const joins = (source) =>
    parseShell(source).map((command) => [command.argv[0].text, command.op, command.nested]);

  test('each command carries the operator that follows it', () => {
    assert.deepEqual(joins('cd a && git add . ; ls || pwd | wc\ndate & true'), [
      ['cd', '&&', undefined],
      ['git', ';', undefined],
      ['ls', '||', undefined],
      ['pwd', '|', undefined],
      ['wc', '\n', undefined],
      ['date', '&', undefined],
      ['true', undefined, undefined],
    ]);
  });

  test('a group closes its last command, whatever follows the group', () => {
    assert.deepEqual(joins('(cd a && ls) && git add .'), [
      ['cd', '&&', undefined],
      ['ls', ')', undefined],
      ['git', undefined, undefined],
    ]);
    assert.deepEqual(joins('cd a && (git add .)'), [
      ['cd', '&&', undefined],
      ['git', ')', undefined],
    ]);
  });

  test('a line break after && keeps the join', () => {
    assert.deepEqual(joins('cd a &&\n  git add .'), [
      ['cd', '&&', undefined],
      ['git', undefined, undefined],
    ]);
  });

  test('commands inside a substitution are marked, at any depth', () => {
    assert.deepEqual(joins('cd a && echo "$(cd b && pwd)" `date` <(ls $(id)) && git add .'), [
      ['cd', '&&', undefined],
      ['cd', '&&', true],
      ['pwd', undefined, true],
      ['date', undefined, true],
      ['id', undefined, true],
      ['ls', undefined, true],
      ['echo', '&&', undefined],
      ['git', undefined, undefined],
    ]);
  });

  test('a command in a heredoc body is marked too', () => {
    assert.deepEqual(joins('cat <<EOF\n$(git push)\nEOF\nls'), [
      ['cat', '\n', undefined],
      ['git', undefined, true],
      ['ls', undefined, undefined],
    ]);
  });
});

describe("a $'…' word", () => {
  const word = (source) => parseShell(source)[0].argv[1];

  test('simple escapes are worked out', () => {
    assert.deepEqual(word("echo $'a\\nb\\tc'"), { text: 'a\nb\tc', dynamic: false, quoted: true });
    assert.equal(word("echo $'it\\'s'").text, "it's");
    assert.equal(word("echo $'a\\\\b'").text, 'a\\b');
    assert.equal(word('echo $\'say \\"hi\\"\'').text, 'say "hi"');
    assert.equal(word("echo $'plain'").dynamic, false);
  });

  test('an escape that stands for another character marks the word as not readable', () => {
    for (const source of [
      "git push origin $'\\x6dain'",
      "git push origin $'\\155ain'",
      "git push origin $'\\u006dain'",
      "git push origin feat$'\\e'",
    ])
      assert.equal(parseShell(source)[0].argv[3].dynamic, true, source);
  });

  test('an unterminated one is an error', () => {
    assert.throws(() => parseShell("echo $'abc"), ShellParseError);
  });
});
