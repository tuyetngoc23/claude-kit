// Run: node --test src/cli/herdr.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-cli-')));
const home = path.join(base, 'home');
const state = path.join(base, 'state');
const fakeBin = path.join(base, 'bin');
const config = path.join(home, '.config', 'herdr', 'config.toml');
const gemini = path.join(home, '.gemini', 'config');
const log = path.join(base, 'herdr.log');
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const bundledScript = fileURLToPath(new URL('../../config/herdr/agy-labels.sh', import.meta.url));

// Stands in for herdr: says where its config is, and accepts a config unless it holds the
// text in STUB_REJECT. It lists its agents only when STUB_AGENTS names them, as a running one.
function fakeHerdr() {
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  const { STUB_LOG, STUB_CONFIG, STUB_REJECT, STUB_DOWN, STUB_AGENTS } = process.env;
  const { HERDR_CONFIG_PATH } = process.env;
  fs.appendFileSync(STUB_LOG, `${JSON.stringify(args)}\n`);
  const call = args.join(' ');
  if (call === '--version') console.log('herdr 9.9.9');
  else if (call === '--help') console.log(`herdr\n\nConfig: ${STUB_CONFIG}\nLogs:   nowhere`);
  else if (call === 'server reload-config') process.exit(STUB_DOWN ? 1 : 0);
  else if (call === 'agent list' && STUB_AGENTS) {
    const agents = STUB_AGENTS.split(',').map((agent) => ({ agent }));
    console.log(JSON.stringify({ result: { agents } }));
  } else if (call === 'config check') {
    let text = '';
    try {
      text = fs.readFileSync(HERDR_CONFIG_PATH, 'utf8');
    } catch {
      // herdr runs on its defaults when the file is not there
    }
    if (STUB_REJECT && text.includes(STUB_REJECT)) {
      console.log(`config: ${HERDR_CONFIG_PATH}: unknown value near ${STUB_REJECT}`);
      process.exit(1);
    }
    console.log('config: ok');
  } else process.exit(64);
}

fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(path.join(fakeBin, 'herdr'), `#!/usr/bin/env node\n(${fakeHerdr})();\n`, {
  mode: 0o755,
});

// Tests run inside herdr panes and Claude sessions too: neither may reach the real ones.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(ANTHROPIC_|CLAUDE_|HERDR_|DISABLE_|DO_NOT_TRACK$)/.test(name),
  ),
);
const nodeDir = path.dirname(process.execPath);
Object.assign(env, {
  HOME: home,
  PATH: [fakeBin, nodeDir, '/usr/bin', '/bin'].join(path.delimiter),
  SHELL: '/bin/zsh',
  ZDOTDIR: '',
  XDG_CONFIG_HOME: '',
  CLAUDE_KIT_ROOT: base,
  CLAUDE_KIT_STATE_DIR: state,
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'kit-config'),
  STUB_LOG: log,
  STUB_CONFIG: config,
});
const ckit = (args, vars = {}) => {
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd: base,
    env: { ...env, ...vars },
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
const herdr = (...args) => {
  const vars = typeof args.at(-1) === 'string' ? {} : args.pop();
  return ckit(['herdr', ...args], vars);
};
const read = (file) => fs.readFileSync(file, 'utf8');
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const record = () => JSON.parse(read(path.join(state, 'herdr.json')));
const calls = () =>
  read(log)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).join(' '));

const WAIT_RULES = `[{ token = "state_text", rules = [
    { starts_with = "🔐", fg = "#f38ba8", bold = true },
    { starts_with = "📋", fg = "#cba6f7", bold = true },
    { starts_with = "❓", fg = "#fab387", bold = true },
    { starts_with = "💬", fg = "#fab387" },
    { starts_with = "⏳", fg = "#f9e2af" },
    { starts_with = "⏰", fg = "#89dceb" },
  ] }],`;
const CLAUDE_ROWS = `claude = [
  ["state_icon", "machine", "workspace", "tab"],
  [{ token = "terminal_title_stripped", rules = [{ equals = "Claude Code", dim = true }] }],
  ${WAIT_RULES}
]
`;
const AGY_ROWS = `agy = [
  ["state_icon", "machine", "workspace", "tab"],
  ["agent"],
  ${WAIT_RULES}
]
`;
// A config that already holds the profile for Claude, written by hand, with its own comments.
const BY_HAND = `onboarding = false

[ui]
status_indicators = "symbols"
agent_panel_sort = "priority"

# Row 2: the name of the session. Row 3: why the pane waits.
[ui.sidebar.agents.rows_by_agent]
${CLAUDE_ROWS}
[ui.toast]
delivery = "system"

[theme]
name = "catppuccin"
auto_switch = false
`;
const HOOKS = `{
  "herdr": {
    "PreInvocation": [
      {
        "command": "bash 'herdr-agent-state.sh' session",
        "timeout": 10,
        "type": "command"
      }
    ]
  }
}`;

after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const dir of [home, state]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(log, '');
});

describe('ckit herdr', () => {
  test('is listed, explains itself, and refuses a call it cannot read', () => {
    assert.match(ckit(['--help']).out, /^ {2}herdr\s+Apply ckit's herdr profile/m);
    const help = herdr('--help');
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit herdr \[status\] \| apply/);
    for (const args of [
      ['--force'],
      ['apply', '--colors', 'neon'],
      ['apply', '--colors'],
      ['off', '--colors', 'ansi'],
      ['apply', 'now'],
      ['status', 'extra'],
      ['pane-colors', '16'],
      ['pane-colors', '256', 'again'],
      ['switch'],
    ]) {
      const run = herdr(...args);
      assert.equal(run.code, 2, args.join(' '));
      assert.match(run.err, /^ckit herdr: .+\nusage: ckit herdr/, args.join(' '));
    }
    assert.equal(fs.existsSync(config), false);
    assert.equal(fs.existsSync(path.join(state, 'herdr.json')), false);
  });

  test('status reads and never writes, with and without herdr', () => {
    const none = herdr('status', { PATH: nodeDir });
    assert.equal(none.code, 0);
    assert.equal(none.out, 'herdr: not on this machine\n');
    const doctor = (vars) => ckit(['doctor'], vars).out;
    assert.match(
      doctor({ PATH: nodeDir }),
      /^herdr profile none \(herdr is not on this machine\)$/m,
    );
    assert.ok(
      doctor().includes(`\nherdr profile not applied · 0 of 7 keys in place · ${config}\n`),
    );
    const fresh = herdr();
    assert.equal(fresh.code, 0);
    assert.match(fresh.out, /^herdr: herdr 9\.9\.9 · ~\/\.config\/herdr\/config\.toml$/m);
    assert.match(fresh.out, /^profile: not applied · 0 of 7 keys in place$/m);
    assert.match(fresh.out, /^ {2}missing {4}ui\.status_indicators = "symbols"$/m);
    assert.match(
      fresh.out,
      /^ {2}missing {4}ui\.sidebar\.agents\.rows_by_agent\.claude \(3 rows\)$/m,
    );
    assert.match(fresh.out, /^wait labels: off$/m);
    assert.match(fresh.out, /^Antigravity hooks: no ~\/\.gemini\/config on this machine$/m);
    assert.match(fresh.out, /^pane colors: 24-bit \(no ckit block in ~\/\.zshenv\)/m);
    assert.doesNotMatch(fresh.out, /\x1b\[/);
    assert.match(fresh.out, /`ckit herdr apply` writes the profile; it asks first\.\n$/);
    assert.equal(fs.existsSync(config), false);
    assert.equal(fs.existsSync(path.join(state, 'herdr.json')), false);
    write(config, BY_HAND);
    assert.match(herdr().out, /^profile: not applied · 6 of 7 keys in place$/m);
  });

  test('apply writes a config herdr can read, and off takes all of it away again', () => {
    const applied = herdr('apply');
    assert.equal(applied.code, 0, applied.err);
    assert.match(applied.out, /^herdr profile \(truecolor\) in ~\/\.config\/herdr\/config\.toml$/m);
    assert.match(applied.out, /^ {2}added {6}ui\.status_indicators = "symbols"$/m);
    assert.match(applied.out, /^ {2}added {6}ui\.sidebar\.agents\.rows_by_agent\.agy \(3 rows\)$/m);
    assert.match(applied.out, /^herdr reloaded its config$/m);
    assert.match(applied.out, /^Antigravity hooks: skipped, there is no ~\/\.gemini\/config/m);
    assert.match(applied.out, /^wait labels: on for Claude sessions started from now on$/m);
    assert.match(applied.out, /^session restore: on for the same sessions; herdr reopens them/m);
    assert.equal(
      read(config),
      [
        '[ui]\nstatus_indicators = "symbols"\nagent_panel_sort = "priority"\n',
        '[ui.toast]\ndelivery = "system"\n',
        '[theme]\nname = "catppuccin"\nauto_switch = false\n',
        `[ui.sidebar.agents.rows_by_agent]\n${AGY_ROWS}${CLAUDE_ROWS}`,
      ].join('\n'),
    );
    assert.deepEqual(calls().slice(-2), ['config check', 'server reload-config']);
    assert.equal(record().decision.answer, 'applied');
    assert.match(
      herdr().out,
      /^profile: applied \d{4}-\d\d-\d\d \(truecolor\) · 7 of 7 keys in place$/m,
    );
    assert.match(herdr().out, /^wait labels: on$/m);
    assert.match(ckit(['doctor']).out, /^herdr profile applied .+ · 7 of 7 keys in place · /m);

    const again = herdr('apply', { STUB_DOWN: '1' });
    assert.match(again.out, /^ {2}unchanged {2}theme\.auto_switch = false$/m);
    assert.doesNotMatch(again.out, /added|updated|reloaded|not running/);

    const off = herdr('off', { STUB_DOWN: '1' });
    assert.equal(off.code, 0, off.err);
    assert.match(off.out, /^herdr profile off in ~\/\.config\/herdr\/config\.toml$/m);
    assert.match(off.out, /^ {2}removed {4}theme\.name$/m);
    assert.match(off.out, /^herdr is not running: it reads the file when it starts$/m);
    assert.match(off.out, /^Antigravity hooks: none on record$/m);
    assert.match(off.out, /^wait labels: off for Claude sessions started from now on$/m);
    assert.match(off.out, /^session restore: off; herdr keeps a command it holds until Claude/m);
    assert.equal(fs.existsSync(config), false);
    assert.deepEqual(record().files, {});
    assert.equal(record().decision.answer, 'off');
    assert.match(
      herdr('off').out,
      /^herdr profile: no herdr config is on record\n.*\nwait labels: were off\n$/s,
    );
  });

  test('status says how many panes herdr reopens with their Claude session', () => {
    const line = (vars) => /^session restore: .*$/m.exec(herdr(vars ?? {}).out)?.[0];
    assert.equal(line(), 'session restore: off');
    assert.equal(herdr('apply').code, 0);
    assert.equal(line(), 'session restore: on · no saved session to read in ~/.config/herdr');

    const ours = { source: 'ckit:claude-resume', agent: 'claude', argv: ['claude'] };
    const theirs = { ...ours, source: 'other:tool' };
    const pane = (resume) => ({ cwd: '/w/app', ...(resume && { agent_resume: resume }) });
    const session = path.join(path.dirname(config), 'session.json');
    const workspaces = [
      { tabs: [{ panes: { 1: pane(ours), 2: pane() } }, { panes: { 3: pane(theirs) } }] },
      { tabs: [{ panes: { 4: pane(ours) } }] },
    ];
    const text = JSON.stringify({ version: 3, workspaces });
    write(session, text);
    const saved = 'Claude in 2 of 4 saved panes';
    assert.equal(line(), `session restore: on · herdr reopens ${saved} when it starts`);
    const held = (count) => `session restore: on · herdr holds a resume command for ${count}`;
    assert.equal(line({ STUB_AGENTS: 'claude,agy,claude' }), `${held('2 of 2')} Claude panes`);
    assert.equal(
      line({ STUB_AGENTS: 'claude,claude,claude' }),
      `${held('2 of 3')} Claude panes; a session reports one at its next prompt or answer`,
    );
    // The file can still count a pane that Claude has left a moment ago.
    assert.equal(line({ STUB_AGENTS: 'claude' }), `${held('1 of 1')} Claude panes`);

    // Inside a pane the session is the one beside that pane's socket.
    const named = path.join(base, 'named');
    write(path.join(named, 'session.json'), JSON.stringify({ workspaces: [] }));
    const socket = { HERDR_SOCKET_PATH: path.join(named, 'herdr.sock') };
    assert.match(line(socket), /on · herdr reopens Claude in 0 of 0 saved panes when it starts$/);
    write(session, 'not json');
    assert.match(line(), /on · no saved session to read in ~\/\.config\/herdr$/);

    // herdr's own switch decides whether a restored pane gets its agent back at all.
    write(session, text);
    write(config, `${read(config)}\n[session]\nresume_agents_on_restore = false\n`);
    const switchedOff = 'herdr has it off: resume_agents_on_restore = false under [session]';
    assert.equal(line(), `session restore: on · ${switchedOff}`);
    assert.equal(herdr('off').code, 0);
    assert.equal(line(), 'session restore: off');
    // What herdr took before `off` it keeps: the pane still comes back with its session.
    write(config, '[session]\nresume_agents_on_restore = true\n');
    assert.equal(
      line(),
      `session restore: off · herdr still reopens ${saved}, until Claude exits there`,
    );
  });

  test('a config written by hand keeps every byte that is not a profile key', () => {
    write(config, BY_HAND);
    const applied = herdr('apply');
    assert.match(
      applied.out,
      /^ {2}unchanged {2}ui\.sidebar\.agents\.rows_by_agent\.claude \(3 rows\)$/m,
    );
    assert.match(applied.out, /^ {2}added {6}ui\.sidebar\.agents\.rows_by_agent\.agy \(3 rows\)$/m);
    assert.equal(applied.out.match(/^ {2}unchanged/gm).length, 6);
    assert.equal(read(config), BY_HAND.replace('\n[ui.toast]', `${AGY_ROWS}\n[ui.toast]`));
    const off = herdr('off');
    assert.equal(off.code, 0, off.err);
    assert.match(off.out, /^ {2}unchanged {2}ui\.sidebar\.agents\.rows_by_agent\.claude$/m);
    assert.match(off.out, /^ {2}removed {4}ui\.sidebar\.agents\.rows_by_agent\.agy$/m);
    assert.equal(read(config), BY_HAND);
  });

  test('off puts back the earlier value of a key, and leaves one the user changed since', () => {
    const earlier = BY_HAND.replace('"symbols"', '"dots"').replace('auto_switch = false\n', '');
    write(config, earlier);
    const applied = herdr('apply');
    assert.match(applied.out, /^ {2}updated {4}ui\.status_indicators: "dots" -> "symbols"$/m);
    assert.match(applied.out, /^ {2}added {6}theme\.auto_switch = false$/m);
    // A second apply must not take ckit's own value for the user's earlier one.
    herdr('apply');
    assert.equal(record().files[config].keys['ui.status_indicators'].previous, '"dots"');
    write(config, read(config).replace('"catppuccin"', '"dracula"   # mine'));
    const off = herdr('off');
    assert.equal(off.code, 0, off.err);
    assert.match(off.out, /^ {2}restored {3}ui\.status_indicators = "dots"$/m);
    assert.match(off.out, /^ {2}removed {4}theme\.auto_switch$/m);
    assert.match(off.out, /^ {2}removed {4}ui\.sidebar\.agents\.rows_by_agent\.agy$/m);
    assert.match(
      off.out,
      /^ {2}kept {7}theme\.name is now "dracula": it was changed after `ckit herdr apply`$/m,
    );
    assert.match(off.out, /^ {2}unchanged {2}ui\.agent_panel_sort = "priority"$/m);
    assert.equal(read(config), earlier.replace('"catppuccin"', '"dracula"   # mine'));
  });

  test('--colors ansi leaves out what a 256-color terminal cannot show, and is remembered', () => {
    write(config, BY_HAND);
    const applied = herdr('apply', '--colors', 'ansi');
    assert.match(applied.out, /^herdr profile \(ansi\) in /m);
    assert.match(applied.out, /^ {2}updated {4}theme\.name: "catppuccin" -> "terminal"$/m);
    assert.match(applied.out, /rows_by_agent\.claude \(3 rows\); the earlier value is on record$/m);
    const text = read(config);
    assert.doesNotMatch(text, /fg = |#f38ba8/);
    assert.match(text, /rules = \[\{ equals = "Claude Code", dim = true \}\]/);
    assert.equal(text.match(/\{ starts_with = "[^"]+", bold = true \},/g).length, 6);
    assert.doesNotMatch(text, /starts_with = "⏳"/);
    const again = herdr('apply');
    assert.match(again.out, /^herdr profile \(ansi\) in /m);
    assert.doesNotMatch(again.out, /added|updated/);
    assert.match(herdr('apply', '--colors', 'truecolor').out, /-> "catppuccin"$/m);
    herdr('off');
    assert.equal(read(config), BY_HAND);
  });

  test('a config that is not safe to edit is left alone, and nothing is recorded', () => {
    const untouched = (text, pattern, vars) => {
      write(config, text);
      const run = herdr('apply', vars);
      assert.equal(run.code, 1, text);
      assert.match(run.err, pattern);
      assert.equal(read(config), text);
      assert.deepEqual(fs.readdirSync(path.dirname(config)), ['config.toml']);
      assert.equal(fs.existsSync(path.join(state, 'herdr.json')), false);
    };
    untouched(
      'theme.name = "nord"\n',
      /^ckit herdr: .+config\.toml: line 1: theme\.name is set through a dotted key/,
    );
    untouched('[ui\n', /config\.toml: line 1: a table header is not closed/);
    untouched(
      '[ui]\nbroken = "yes"\n',
      /herdr reports problems in this file\. Fix them first; nothing was changed\nconfig: .+broken/,
      { STUB_REJECT: 'broken' },
    );
    untouched(
      '[ui]\n',
      /herdr does not accept the changed file, so nothing was written\nconfig: .+config\.toml: unknown value near agy/,
      { STUB_REJECT: 'agy' },
    );
    assert.match(herdr().out, /^wait labels: off$/m);
    const gone = herdr('apply', { PATH: nodeDir });
    assert.equal(gone.code, 1);
    assert.match(gone.err, /^ckit herdr: herdr is not on this machine/);
  });

  test('Antigravity gets a hook block next to the ones it has, and loses only that block', () => {
    write(path.join(gemini, 'hooks.json'), HOOKS);
    const script = path.join(gemini, 'hooks', 'ckit-herdr-labels.sh');
    assert.match(herdr().out, /^Antigravity hooks: not installed$/m);
    const applied = herdr('apply');
    assert.match(applied.out, /^Antigravity hooks: added to ~\/\.gemini\/config\/hooks\.json$/m);
    const hooks = JSON.parse(read(path.join(gemini, 'hooks.json')));
    assert.deepEqual(Object.keys(hooks), ['herdr', 'ckit-herdr']);
    assert.deepEqual(hooks.herdr, JSON.parse(HOOKS).herdr);
    const block = hooks['ckit-herdr'];
    assert.deepEqual(Object.keys(block), ['PreToolUse', 'PostToolUse', 'Stop']);
    assert.deepEqual(
      block.PreToolUse.map((group) => [group.matcher, group.hooks[0].command]),
      [
        ['ask_question', `sh '${script}' question`],
        ['ask_permission', `sh '${script}' permission`],
      ],
    );
    assert.equal(block.Stop[0].command, `sh '${script}' stop`);
    assert.equal(read(script), read(bundledScript));
    assert.equal(fs.statSync(script).mode & 0o111, 0o111);
    assert.match(herdr().out, /^Antigravity hooks: installed · ~\/\.gemini\/config\/hooks\.json$/m);
    assert.match(herdr('apply').out, /^Antigravity hooks: unchanged in /m);

    // Another program may write the file back with its keys in another order.
    const stop = block.Stop.map(({ type, command, timeout }) => ({ timeout, command, type }));
    const sorted = { 'ckit-herdr': { ...block, Stop: stop }, herdr: hooks.herdr };
    write(path.join(gemini, 'hooks.json'), JSON.stringify(sorted, null, 2));
    assert.match(herdr().out, /^Antigravity hooks: installed · /m);

    const off = herdr('off');
    assert.match(off.out, /^Antigravity hooks: removed from ~\/\.gemini\/config\/hooks\.json$/m);
    assert.equal(read(path.join(gemini, 'hooks.json')), HOOKS);
    assert.equal(fs.existsSync(script), false);
  });

  test('a hook block the user changed stays, and a hooks.json that cannot be read stops only that part', () => {
    const file = path.join(gemini, 'hooks.json');
    fs.mkdirSync(gemini, { recursive: true });
    herdr('apply');
    const created = JSON.parse(read(file));
    assert.deepEqual(Object.keys(created), ['ckit-herdr']);
    created['ckit-herdr'].Stop = [];
    write(file, JSON.stringify(created));
    const kept = herdr('off');
    assert.match(
      kept.out,
      /^Antigravity hooks: kept ~\/\.gemini\/config\/hooks\.json: changed after/m,
    );
    assert.equal(read(file), JSON.stringify(created));
    assert.equal(fs.existsSync(path.join(gemini, 'hooks', 'ckit-herdr-labels.sh')), true);

    fs.rmSync(file);
    herdr('apply');
    herdr('off');
    assert.equal(fs.existsSync(file), false, 'a hooks.json that apply created goes away with it');

    write(file, '{ not json');
    const broken = herdr('apply');
    assert.equal(broken.code, 1);
    assert.match(
      broken.out,
      /^Antigravity hooks: not changed \(.+hooks\.json: it is not valid JSON/m,
    );
    assert.match(broken.out, /^wait labels: on/m);
    assert.equal(read(file), '{ not json');
    assert.equal(record().decision.answer, 'applied');
  });

  test('pane-colors adds one block to the shell startup file and removes exactly that', () => {
    const zshenv = path.join(home, '.zshenv');
    const sourced = (vars) =>
      spawnSync('sh', ['-c', `. "${zshenv}"; echo "\${COLORTERM-unset}"`], {
        env: { PATH: env.PATH, COLORTERM: 'truecolor', ...vars },
        encoding: 'utf8',
      }).stdout.trim();
    assert.match(
      herdr('pane-colors').out,
      /^pane colors: 24-bit \(no ckit block in ~\/\.zshenv\) · COLORTERM here: /,
    );
    assert.equal(fs.existsSync(zshenv), false);

    write(zshenv, 'export EDITOR=vi\n');
    const on = herdr('pane-colors', '256');
    assert.equal(on.code, 0, on.err);
    assert.match(
      on.out,
      /^updated ~\/\.zshenv: programs started in herdr panes use 256 colors; restart/,
    );
    assert.match(
      read(zshenv),
      /^export EDITOR=vi\n\n# >>> ckit herdr pane-colors >>>\n# .+\nif \[ .+ \]; then unset COLORTERM; fi\n# <<< ckit herdr pane-colors <<<\n$/,
    );
    assert.equal(sourced({ TERM_PROGRAM: 'herdr' }), 'unset');
    assert.equal(sourced({ TERM_PROGRAM: 'iTerm.app' }), 'truecolor');
    assert.equal(sourced({}), 'truecolor');
    assert.match(
      herdr('pane-colors', '256').out,
      /^unchanged ~\/\.zshenv: pane colors were 256 already$/m,
    );
    assert.match(herdr('pane-colors').out, /^pane colors: 256 \(ckit block in ~\/\.zshenv\)/);
    assert.match(herdr().out, /^pane colors: 256 /m);

    const back = herdr('pane-colors', 'truecolor');
    assert.match(back.out, /^updated ~\/\.zshenv: ckit's block is gone/);
    assert.equal(read(zshenv), 'export EDITOR=vi\n');
    assert.match(herdr('pane-colors', 'truecolor').out, /^unchanged /);

    const bash = { SHELL: '/usr/bin/bash' };
    herdr('pane-colors', '256', bash);
    assert.match(read(path.join(home, '.bashrc')), /^# >>> ckit herdr pane-colors >>>\n/);
    const fish = herdr('pane-colors', '256', { SHELL: '/usr/bin/fish' });
    assert.equal(fish.code, 1);
    assert.match(
      fish.err,
      /^ckit herdr: the shell is fish, .+: if \[ "\$\{TERM_PROGRAM:-\}" = herdr \]; then unset COLORTERM; fi$/m,
    );
  });

  test('decline is remembered and changes nothing else', () => {
    const declined = herdr('decline');
    assert.equal(declined.code, 0);
    assert.match(declined.out, /^herdr profile: declined; ckit will not offer it again\./);
    assert.equal(record().decision.answer, 'declined');
    assert.match(herdr().out, /^profile: declined \d{4}-\d\d-\d\d · 0 of 7 keys in place$/m);
    assert.equal(fs.existsSync(config), false);
  });

  test('the session guard asks before a change and refuses where it cannot ask', () => {
    const asked = ckit(['policy', 'ckit herdr apply', 'ckit herdr pane-colors 256']);
    assert.equal(asked.code, 1);
    assert.match(asked.out, /^ask {3}ckit herdr apply\n {6}herdr profile: this writes/m);
    assert.match(asked.out, /^ask {3}ckit herdr pane-colors 256\n {6}herdr pane colors: /m);
    assert.equal(
      ckit(['policy', 'ckit herdr', 'ckit herdr decline', 'ckit herdr pane-colors']).code,
      0,
    );
    const refused = ckit(['policy', '--mode', 'bypassPermissions', 'ckit herdr off']);
    assert.equal(refused.code, 2);
    assert.match(refused.out, /\(bypassPermissions\) cannot ask the user/);
  });
});
