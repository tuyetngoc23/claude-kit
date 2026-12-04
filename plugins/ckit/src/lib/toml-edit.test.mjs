// Run: node --test src/lib/toml-edit.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TomlError, tomlGet, tomlRemove, tomlSet, tomlValue } from './toml-edit.mjs';

const CONFIG = `onboarding = false

[ui]
status_indicators = "dots"   # the default
agent_panel_sort = "priority"

# Row 2: the name of the session.
[ui.sidebar.agents.rows_by_agent]
claude = [
  ["state_icon", "machine", "workspace", "tab"],
  [{ token = "state_text", rules = [
    { starts_with = "#1", fg = "#f38ba8", bold = true },
    { equals = "a ] b", dim = true }, # a comment inside the array
  ] }],
]

[theme]
name = 'catppuccin'
`;

const refuses = (text, target, pattern) =>
  assert.throws(
    () => tomlGet(text, target),
    (error) => error instanceof TomlError && pattern.test(error.message),
    `${target.join('.')} in ${JSON.stringify(text)}`,
  );

describe('toml-edit', () => {
  test('reads a value as the text between "=" and the end of the value', () => {
    assert.equal(tomlGet(CONFIG, ['onboarding']), 'false');
    assert.equal(tomlGet(CONFIG, ['ui', 'status_indicators']), '"dots"');
    assert.equal(tomlGet(CONFIG, ['theme', 'name']), "'catppuccin'");
    const rows = tomlGet(CONFIG, ['ui', 'sidebar', 'agents', 'rows_by_agent', 'claude']);
    assert.match(rows, /^\[\n {2}\["state_icon"/);
    assert.match(rows, /\] \}\],\n\]$/);
    assert.equal(tomlGet(CONFIG, ['ui', 'missing']), null);
    assert.equal(tomlGet(CONFIG, ['nowhere', 'key']), null);
    assert.equal(tomlGet('', ['ui', 'key']), null);
  });

  test('replaces a value in place and keeps every other byte', () => {
    const next = tomlSet(CONFIG, ['ui', 'status_indicators'], '"symbols"');
    assert.equal(next, CONFIG.replace('"dots"   # the default', '"symbols"   # the default'));
    const rows = ['ui', 'sidebar', 'agents', 'rows_by_agent', 'claude'];
    assert.equal(
      tomlSet(CONFIG, rows, '[["agent"]]'),
      CONFIG.replace(/claude = \[\n[\s\S]*?\n\]\n/, 'claude = [["agent"]]\n'),
    );
    assert.equal(tomlSet(next, ['ui', 'status_indicators'], '"dots"'), CONFIG);
  });

  test('adds a key after the last key of its table', () => {
    assert.equal(
      tomlSet(CONFIG, ['ui', 'sidebar', 'agents', 'rows_by_agent', 'agy'], '[["agent"]]'),
      CONFIG.replace('\n]\n\n[theme]', '\n]\nagy = [["agent"]]\n\n[theme]'),
    );
    assert.equal(
      tomlSet(CONFIG, ['ui', 'toast_width'], '30'),
      CONFIG.replace('"priority"\n', '"priority"\ntoast_width = 30\n'),
    );
    assert.equal(
      tomlSet(CONFIG, ['root_key'], 'true'),
      CONFIG.replace('\n', '\nroot_key = true\n'),
    );
    assert.equal(tomlSet('[ui]\n', ['top'], '1'), 'top = 1\n[ui]\n');
    assert.equal(tomlSet('[ui]', ['ui', 'a'], '1'), '[ui]\na = 1\n');
    assert.equal(tomlSet('[ui]\na = 1', ['ui', 'b'], '2'), '[ui]\na = 1\nb = 2\n');
  });

  test('adds a table at the end when the file has none for the key', () => {
    assert.equal(
      tomlSet(CONFIG, ['ui', 'toast', 'delivery'], '"system"'),
      `${CONFIG}\n[ui.toast]\ndelivery = "system"\n`,
    );
    assert.equal(tomlSet('', ['theme', 'name'], '"nord"'), '[theme]\nname = "nord"\n');
    assert.equal(
      tomlSet('a = 1', ['theme', 'name'], '"nord"'),
      'a = 1\n\n[theme]\nname = "nord"\n',
    );
    assert.equal(tomlSet('a = 1\n\n', ['t', 'k'], '2'), 'a = 1\n\n[t]\nk = 2\n');
    assert.equal(tomlSet('', ['odd table', 'odd key'], '1'), '["odd table"]\n"odd key" = 1\n');
    // A table whose only header belongs to a sub-table still gets its own header.
    const nested = '[ui.toast.extra]\nx = 1\n';
    assert.equal(
      tomlSet(nested, ['ui', 'toast', 'delivery'], '"system"'),
      `${nested}\n[ui.toast]\ndelivery = "system"\n`,
    );
  });

  test('removes the line of a key, and only that line', () => {
    const added = tomlSet(CONFIG, ['ui', 'toast_width'], '30');
    assert.equal(tomlRemove(added, ['ui', 'toast_width']), CONFIG);
    const rows = ['ui', 'sidebar', 'agents', 'rows_by_agent', 'claude'];
    assert.equal(tomlRemove(CONFIG, rows), CONFIG.replace(/claude = \[\n[\s\S]*?\n\]\n/, ''));
    assert.equal(tomlRemove(CONFIG, ['ui', 'missing']), CONFIG);
    assert.equal(tomlRemove('[t]\na = 1 # note', ['t', 'a']), '[t]\n');
  });

  test('keeps the line endings of the file', () => {
    const crlf = '[ui]\r\na = 1\r\n\r\n[theme]\r\nname = "nord"\r\n';
    assert.equal(tomlGet(crlf, ['ui', 'a']), '1');
    assert.equal(tomlSet(crlf, ['ui', 'b'], '2'), crlf.replace('a = 1\r\n', 'a = 1\r\nb = 2\r\n'));
    assert.equal(tomlSet(crlf, ['new', 'k'], '2'), `${crlf}\r\n[new]\r\nk = 2\r\n`);
    assert.equal(tomlSet(crlf, ['theme', 'name'], '"x"'), crlf.replace('"nord"', '"x"'));
  });

  test('reads past strings, comments and nested values without losing its place', () => {
    const text = [
      'a = "x # not a comment ] }"  # a comment with "quotes" and [brackets]',
      "b = 'C:\\path\\'",
      'c = """',
      'two "quoted" lines',
      '[not a table]',
      '"""',
      "d = '''",
      "it's raw \\",
      "'''",
      'e = [1, [2, 3], { k = "v, }", n = { deep = [true] } }]',
      'f = 1979-05-27 07:32:00   ',
      '"quoted key" = 1',
      'g = "tail\\\\"',
      '[t] # header comment',
      'last = 0x1F',
    ].join('\n');
    assert.equal(tomlGet(text, ['a']), '"x # not a comment ] }"');
    assert.equal(tomlGet(text, ['b']), "'C:\\path\\'");
    assert.equal(tomlGet(text, ['c']), '"""\ntwo "quoted" lines\n[not a table]\n"""');
    assert.equal(tomlGet(text, ['d']), "'''\nit's raw \\\n'''");
    assert.equal(tomlGet(text, ['e']), '[1, [2, 3], { k = "v, }", n = { deep = [true] } }]');
    assert.equal(tomlGet(text, ['f']), '1979-05-27 07:32:00');
    assert.equal(tomlGet(text, ['quoted key']), '1');
    assert.equal(tomlGet(text, ['g']), '"tail\\\\"');
    assert.equal(tomlGet(text, ['t', 'last']), '0x1F');
    assert.equal(tomlGet('\uFEFFa = 1\n', ['a']), '1');
  });

  test('refuses a key that the file writes in another form', () => {
    const target = ['ui', 'toast', 'delivery'];
    refuses(
      'ui.toast.delivery = "x"\n',
      target,
      /^line 1: ui\.toast\.delivery is set through a dotted key/,
    );
    refuses('[ui]\ntoast.delivery = "x"\n', target, /^line 2: .*dotted key or an inline table/);
    refuses('[ui]\ntoast = { delivery = "x" }\n', target, /^line 2: .*inline table/);
    refuses('ui = { toast = {} }\n', target, /^line 1: .*inline table/);
    refuses('[ui]\ntoast.other = 1\n', target, /^line 2: .*a table that a dotted key defines/);
    refuses('ui.toast.other = 1\n', target, /a table that a dotted key defines/);
    refuses('[[ui]]\nx = 1\n', target, /^line 1: .*inside a \[\[table\]\]/);
    refuses('[[ui.toast]]\nx = 1\n', target, /inside a \[\[table\]\]/);
    refuses('[ui.toast.delivery]\nx = 1\n', target, /^line 1: ui\.toast\.delivery is a table/);
    refuses('[ui.toast]\ndelivery.kind = 1\n', target, /^line 2: .*is a table/);
    refuses('[ui.toast]\ndelivery = 1\ndelivery = 2\n', target, /^line 3: .*set twice/);
    refuses('[ui.toast]\na = 1\n[x]\n[ui.toast]\n', target, /^line 4: .*two headers/);
    assert.throws(() => tomlSet('[ui]\ntoast.delivery = "x"\n', target, '"y"'), TomlError);
    assert.throws(() => tomlRemove('ui.toast.delivery = "x"\n', target), TomlError);
    // A dotted key next to the target, or another table's key of the same name, is no obstacle.
    assert.equal(tomlGet('ui.other = 1\n[ui.toast]\ndelivery = 2\n', target), '2');
    assert.equal(tomlGet('[x]\ntoast.delivery = 1\n[ui.toast]\ndelivery = 2\n', target), '2');
  });

  test('says where a file stops being readable', () => {
    for (const [text, pattern] of [
      ['a = "open\nb = 1\n', /^line 1: a string is not closed/],
      ['a = 1\nb = [1, 2\n', /^line 3: "," or "\]" is missing/],
      ['a = 1\nb = ["x" "y"]\n', /^line 2: "," or "\]" is missing/],
      ['a = { k 1 }\n', /^line 1: "=" is missing/],
      ['a = "x" y\n', /^line 1: text follows a value/],
      ['[ui\na = 1\n', /^line 1: a table header is not closed/],
      ['= 1\n', /^line 1: a key is missing/],
      ['a =\n', /^line 1: a value is missing/],
    ])
      assert.throws(
        () => tomlGet(text, ['x', 'y']),
        (error) => pattern.test(error.message),
        text,
      );
  });

  test('writes values the way TOML reads them', () => {
    assert.equal(tomlValue('plain'), '"plain"');
    assert.equal(tomlValue('say "hi" \\ 🔐\n'), '"say \\"hi\\" \\\\ 🔐\\n"');
    assert.equal(tomlValue(false), 'false');
    assert.equal(tomlValue(30), '30');
    assert.equal(tomlValue(['a', 1, [true]]), '["a", 1, [true]]');
    assert.equal(
      tomlValue({ starts_with: '⏳', fg: '#f9e2af', 'odd key': {} }),
      '{ starts_with = "⏳", fg = "#f9e2af", "odd key" = {} }',
    );
  });
});
