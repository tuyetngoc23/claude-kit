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
// The command's own temporary folder, so a test can see that it leaves nothing there.
const tmp = path.join(base, 'tmp');
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const bundledScript = fileURLToPath(new URL('../../config/herdr/agy-labels.sh', import.meta.url));
const bundledRules = fileURLToPath(
  new URL('../../config/herdr/agy-detection.toml', import.meta.url),
);
// The rules herdr downloaded for Antigravity, and the override it reads in their place.
const remote = path.join(base, 'herdr-state', 'agy.toml');
const rules = path.join(home, '.config', 'herdr', 'agent-detection', 'agy.toml');
const REMOTE = 'id = "agy"\nversion = "2026.1"\n\n[[rules]]\nid = "theirs"\nstate = "working"\n';

// Stands in for herdr: says where its config is, and accepts a config unless it holds the
// text in STUB_REJECT. It lists its agents only when STUB_AGENTS names them, as a running one.
function fakeHerdr() {
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  const { STUB_LOG, STUB_CONFIG, STUB_REJECT, STUB_DOWN, STUB_AGENTS } = process.env;
  const { STUB_REMOTE, STUB_BLIND, HERDR_CONFIG_PATH, HOME, XDG_CONFIG_HOME } = process.env;
  fs.appendFileSync(STUB_LOG, `${JSON.stringify(args)}\n`);
  const call = args.join(' ');
  const text = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  if (call === '--version') console.log('herdr 9.9.9');
  else if (call === '--help') console.log(`herdr\n\nConfig: ${STUB_CONFIG}\nLogs:   nowhere`);
  else if (call === 'server reload-config' || call === 'server reload-agent-manifests')
    process.exit(STUB_DOWN ? 1 : 0);
  else if (call.startsWith('agent explain --file ')) {
    // Like herdr: an override it cannot read is dropped with a warning, and the downloaded rules
    // are read in its place. With STUB_BLIND it looks for the override somewhere else than HOME.
    const dir = XDG_CONFIG_HOME || path.join(HOME, '.config');
    const override = path.join(dir, 'herdr', 'agent-detection', 'agy.toml');
    const own = STUB_BLIND && override.startsWith(HOME) ? null : text(override);
    const bad = own !== null && Boolean(STUB_REJECT) && own.includes(STUB_REJECT);
    const downloaded = STUB_REMOTE ? text(STUB_REMOTE) : null;
    const used = own !== null && !bad ? own : downloaded;
    const source = downloaded === null ? 'bundled' : `remote:${STUB_REMOTE}`;
    const answer = {
      state: 'idle',
      manifest_source: own !== null && !bad ? override : source,
      manifest_version: /^version = "(.+)"$/m.exec(used ?? '')?.[1] ?? 'built-in',
      warning: bad ? `local override ignored: ${STUB_REJECT}` : null,
    };
    console.log(JSON.stringify(answer));
  } else if (call === 'agent list' && STUB_AGENTS) {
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
// Stands in for the Antigravity CLI, which prints its version alone.
const fakeAgy = '#!/bin/sh\n[ -n "$STUB_AGY" ] || exit 1\necho "$STUB_AGY"\n';
fs.writeFileSync(path.join(fakeBin, 'agy'), fakeAgy, { mode: 0o755 });

// Tests run inside herdr panes and Claude sessions too: neither may reach the real ones.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(AGY_|ANTHROPIC_|CLAUDE_|HERDR_|DISABLE_|DO_NOT_TRACK$)/.test(name),
  ),
);
const nodeDir = path.dirname(process.execPath);
Object.assign(env, {
  HOME: home,
  TMPDIR: tmp,
  PATH: [fakeBin, nodeDir, '/usr/bin', '/bin'].join(path.delimiter),
  SHELL: '/bin/zsh',
  ZDOTDIR: '',
  XDG_CONFIG_HOME: '',
  CLAUDE_KIT_ROOT: base,
  CLAUDE_KIT_STATE_DIR: state,
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'kit-config'),
  STUB_LOG: log,
  STUB_CONFIG: config,
  STUB_REMOTE: remote,
  STUB_AGY: '1.6.3',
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
  for (const dir of [home, state, tmp]) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of [home, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  fs.writeFileSync(remote, REMOTE);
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
    assert.doesNotMatch(fresh.out, /^Antigravity (rules|signal):/m);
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
    assert.doesNotMatch(applied.out, /^Antigravity (rules|signal):/m);
    assert.equal(fs.existsSync(rules), false);
    assert.equal(fs.existsSync(path.join(home, '.zshenv')), false);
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
    assert.match(off.out, /^Antigravity rules: none on record$/m);
    assert.match(off.out, /^Antigravity signal: no block to remove$/m);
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
    assert.deepEqual(Object.keys(block), ['PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop']);
    const groups = (event) => block[event].map(({ matcher, hooks: [hook] }) => [matcher, hook]);
    const runs = (event) => ({ type: 'command', command: `sh '${script}' ${event}`, timeout: 5 });
    assert.deepEqual(groups('PreToolUse'), [['.*', runs('pre')]]);
    assert.deepEqual(groups('PostToolUse'), [['.*', runs('post')]]);
    assert.deepEqual(block.PreInvocation, [runs('turn')]);
    assert.deepEqual(block.Stop, [runs('stop')]);
    assert.equal(read(script), read(bundledScript));
    assert.equal(fs.statSync(script).mode & 0o111, 0o111);
    assert.match(herdr().out, /^Antigravity hooks: installed · ~\/\.gemini\/config\/hooks\.json$/m);
    assert.match(herdr('apply').out, /^Antigravity hooks: unchanged in /m);

    // The script of an earlier ckit is replaced, also where the block has stayed the same.
    write(script, '#!/bin/sh\necho "{}"\n');
    assert.match(herdr('apply').out, /^Antigravity hooks: updated in /m);
    assert.equal(read(script), read(bundledScript));

    // Another program may write the file back with its keys in another order.
    const stop = block.Stop.map(({ type, command, timeout }) => ({ timeout, command, type }));
    const sorted = { 'ckit-herdr': { ...block, Stop: stop }, herdr: hooks.herdr };
    write(path.join(gemini, 'hooks.json'), JSON.stringify(sorted, null, 2));
    assert.match(herdr().out, /^Antigravity hooks: installed · /m);

    // The script keeps the tool calls that are open in ckit's state folder.
    const openCalls = path.join(state, 'herdr', 'agy');
    write(path.join(openCalls, 'w1:p1,c1,000004,call_4,run_command'), '');
    const off = herdr('off');
    assert.match(off.out, /^Antigravity hooks: removed from ~\/\.gemini\/config\/hooks\.json$/m);
    assert.equal(read(path.join(gemini, 'hooks.json')), HOOKS);
    assert.equal(fs.existsSync(script), false);
    assert.equal(fs.existsSync(openCalls), false);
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

  test('an Antigravity that takes {} for a refusal gets no hook before a tool', () => {
    fs.mkdirSync(gemini, { recursive: true });
    const file = path.join(gemini, 'hooks.json');
    const events = () => Object.keys(JSON.parse(read(file))['ckit-herdr']);
    const needs = 'the labels for a permission and a question need Antigravity CLI 1.5.30 or newer';
    const line = (run) => /^Antigravity hooks: (.*)$/m.exec(run.out)[1];
    for (const [version, found] of [
      ['1.5.29', 'this one is 1.5.29'],
      ['0.9.40', 'this one is 0.9.40'],
      ['', '`agy --version` did not answer'],
    ]) {
      const applied = herdr('apply', { STUB_AGY: version });
      assert.equal(applied.code, 0, applied.err);
      assert.match(line(applied), /^(added to|unchanged in) ~\/\.gemini\/config\/hooks\.json · /);
      assert.ok(line(applied).endsWith(` · ${needs}, and ${found}`), line(applied));
      assert.deepEqual(events(), ['PostToolUse', 'PreInvocation', 'Stop']);
      assert.equal(line(herdr()), `installed · ~/.gemini/config/hooks.json · ${needs}`);
    }
    for (const version of ['1.5.30', '1.6.3', '1.10.2', '2.0.0']) {
      const applied = herdr('apply', { STUB_AGY: version });
      assert.match(line(applied), /^(updated|unchanged) in ~\/\.gemini\/config\/hooks\.json$/);
      assert.equal(events()[0], 'PreToolUse', version);
    }
    assert.equal(line(herdr()), 'installed · ~/.gemini/config/hooks.json');
  });

  test('a block that an earlier ckit wrote is named as such, and apply brings it up to date', () => {
    fs.mkdirSync(gemini, { recursive: true });
    herdr('apply');
    const script = path.join(gemini, 'hooks', 'ckit-herdr-labels.sh');
    const earlier = { Stop: [{ type: 'command', command: `sh '${script}' stop`, timeout: 5 }] };
    write(path.join(gemini, 'hooks.json'), JSON.stringify({ 'ckit-herdr': earlier }, null, 2));
    const noted = record();
    noted.agy.block = earlier;
    write(path.join(state, 'herdr.json'), JSON.stringify(noted));
    assert.match(
      herdr().out,
      /^Antigravity hooks: an older block is installed: `ckit herdr apply` brings it up to date$/m,
    );
    assert.match(herdr('apply').out, /^Antigravity hooks: updated in ~\/\.gemini\/config\//m);
    assert.match(herdr().out, /^Antigravity hooks: installed · ~\/\.gemini\/config\/hooks\.json$/m);
  });

  test("Antigravity's dialogs get ckit's rules after herdr's own, in a file herdr has checked", () => {
    fs.mkdirSync(gemini, { recursive: true });
    const shown = '~/.config/herdr/agent-detection/agy.toml';
    const line = (run) => /^Antigravity rules: (.*)$/m.exec(run.out)[1];
    assert.equal(line(herdr()), 'not installed');
    const applied = herdr('apply');
    assert.equal(applied.code, 0, applied.err);
    const built = `(herdr's rules 2026.1 with ckit's)`;
    assert.equal(line(applied), `written to ${shown} ${built} · herdr reloaded its rules`);
    const text = read(rules);
    assert.match(text, /^# Written by `ckit herdr apply`: herdr's own rules for Antigravity, then/);
    assert.ok(text.endsWith(`\n\n${REMOTE}\n${read(bundledRules)}`));
    assert.equal(record().detection.file, rules);
    assert.equal(record().detection.from.file, remote);
    assert.equal(record().detection.from.version, '2026.1');
    // herdr was asked three times: for its own rules, about the copy, and where it reads them.
    const asked = calls().filter((call) => call.startsWith('agent explain --file '));
    assert.equal(asked.length, 3);
    assert.equal(calls().filter((call) => call === 'server reload-agent-manifests').length, 1);
    assert.equal(line(herdr()), `installed · ${shown} ${built}`);
    assert.equal(line(herdr('apply', { STUB_DOWN: '1' })), `unchanged in ${shown}`);
    assert.equal(read(rules), text);

    // herdr downloads newer rules of its own: the copy hides them until it is built again.
    write(remote, REMOTE.replace('2026.1', '2026.2'));
    assert.equal(
      line(herdr()),
      `installed · ${shown} ${built} · herdr has newer rules of its own: \`ckit herdr apply\` brings it up to date`,
    );
    assert.equal(
      line(herdr('apply', { STUB_DOWN: '1' })),
      `written to ${shown} (herdr's rules 2026.2 with ckit's) · herdr is not running: it reads them when it starts`,
    );
    assert.match(read(rules), /^version = "2026\.2"$/m);
    assert.equal(line(herdr()), `installed · ${shown} (herdr's rules 2026.2 with ckit's)`);

    assert.equal(line(herdr('off')), `removed ${shown} · herdr reloaded its rules`);
    assert.equal(fs.existsSync(path.dirname(rules)), false);
    assert.equal(record().detection, undefined);
    assert.equal(line(herdr('off')), 'none on record');
  });

  test("a rules file that is not ckit's stays, and one herdr cannot use is never left behind", () => {
    fs.mkdirSync(gemini, { recursive: true });
    const shown = '~/.config/herdr/agent-detection/agy.toml';
    const line = (run) => /^Antigravity rules: (.*)$/m.exec(run.out)[1];
    const mine = 'id = "agy"\n# mine\n';
    write(rules, mine);
    const kept = herdr('apply');
    assert.equal(kept.code, 0, kept.err);
    assert.equal(
      line(kept),
      `kept ${shown}: ckit did not write it, or it was changed since. Remove it and run \`ckit herdr apply\` again for ckit's rules`,
    );
    assert.equal(read(rules), mine);
    assert.equal(record().detection, undefined);
    assert.equal(line(herdr()), `not installed · ${shown} is not ckit's`);
    assert.equal(line(herdr('off')), 'none on record');
    assert.equal(read(rules), mine);

    // The file ckit wrote, changed by hand since: it stays through `apply` and through `off`.
    fs.rmSync(rules);
    herdr('apply');
    write(rules, `${read(rules)}# mine\n`);
    assert.match(line(herdr('apply')), /^kept .+: ckit did not write it, or it was changed since/);
    assert.equal(line(herdr('off')), `kept ${shown}: changed after \`ckit herdr apply\``);
    assert.match(read(rules), /\n# mine\n$/);
    assert.equal(record().detection, undefined);

    fs.rmSync(rules);
    const untouched = (vars, pattern) => {
      const run = herdr('apply', vars);
      assert.equal(run.code, 1);
      assert.match(line(run), pattern);
      assert.match(run.out, /^wait labels: on/m);
      assert.equal(fs.existsSync(rules), false);
      assert.equal(record().detection, undefined);
    };
    untouched(
      { STUB_REMOTE: '' },
      /^not changed \(herdr has not downloaded its rules for Antigravity, .+ Run `herdr server update-agent-manifests`, then `ckit herdr apply` again\)$/,
    );
    untouched(
      { STUB_REJECT: 'ckit_dialog_footer' },
      /^not changed \(herdr does not accept ckit's rules for Antigravity, so nothing was written \(local override ignored: ckit_dialog_footer\)\)$/,
    );
    untouched(
      { STUB_BLIND: '1' },
      /^not changed \(herdr does not read .+agy\.toml \(it reads remote:.+\), so that file was taken out again\)$/,
    );
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  test('Antigravity is asked to say that it waits, by one block in the shell startup file', () => {
    fs.mkdirSync(gemini, { recursive: true });
    const zshenv = path.join(home, '.zshenv');
    const line = (run) => /^Antigravity signal: (.*)$/m.exec(run.out)[1];
    const sourced = (vars) =>
      spawnSync('sh', ['-c', `. "${zshenv}"; echo "\${AGY_CLI_OSC94-unset}"`], {
        env: { PATH: env.PATH, ...vars },
        encoding: 'utf8',
      }).stdout.trim();
    assert.equal(line(herdr()), 'off (no ckit block in ~/.zshenv) · AGY_CLI_OSC94 here: unset');

    write(zshenv, 'export EDITOR=vi\n');
    herdr('pane-colors', '256');
    const colors = read(zshenv);
    assert.equal(
      line(herdr('apply')),
      'block added to ~/.zshenv; it counts for Antigravity started from a new shell in a herdr pane',
    );
    assert.ok(read(zshenv).startsWith(`${colors}\n# >>> ckit herdr agy-signal >>>\n# `));
    const SIGNAL =
      'if [ "${HERDR_ENV:-}" = 1 ]; then export AGY_CLI_OSC94="${AGY_CLI_OSC94:-on}"; fi';
    assert.ok(read(zshenv).endsWith(`\n${SIGNAL}\n# <<< ckit herdr agy-signal <<<\n`));
    assert.equal(sourced({ HERDR_ENV: '1' }), 'on');
    assert.equal(sourced({ HERDR_ENV: '1', AGY_CLI_OSC94: 'off' }), 'off', 'a set value stays');
    assert.equal(sourced({ TERM_PROGRAM: 'herdr' }), 'unset');
    assert.equal(sourced({}), 'unset');
    assert.equal(line(herdr('apply')), 'unchanged in ~/.zshenv');

    // The block of an earlier ckit is replaced where it stands, and nothing around it moves.
    const current = read(zshenv);
    write(zshenv, `${current.replace(SIGNAL, 'export AGY_CLI_OSC94=on')}export PAGER=less\n`);
    assert.equal(
      line(herdr('apply')),
      'block updated in ~/.zshenv; it counts for Antigravity started from a new shell in a herdr pane',
    );
    assert.equal(read(zshenv), `${current}export PAGER=less\n`);
    write(zshenv, current);
    assert.equal(
      line(herdr({ AGY_CLI_OSC94: 'on' })),
      'on (ckit block in ~/.zshenv) · AGY_CLI_OSC94 here: on',
    );

    // Each block goes alone: `off` leaves the pane colors, and they leave the signal.
    assert.equal(line(herdr('off')), 'block removed from ~/.zshenv');
    assert.equal(read(zshenv), colors);
    assert.equal(line(herdr('off')), 'no block to remove');
    herdr('apply');
    herdr('pane-colors', 'truecolor');
    assert.match(read(zshenv), /^export EDITOR=vi\n\n# >>> ckit herdr agy-signal >>>\n/);
    herdr('off');
    assert.equal(read(zshenv), 'export EDITOR=vi\n');

    const fish = herdr('apply', { SHELL: '/usr/bin/fish' });
    assert.equal(fish.code, 0, fish.err);
    assert.match(line(fish), /^not set: the shell is fish, .+; in sh that is: if \[ /);
    assert.ok(line(fish).endsWith(`; in sh that is: ${SIGNAL}`));
    assert.equal(
      line(herdr({ SHELL: '/usr/bin/fish' })),
      'off (this shell is not zsh or bash) · AGY_CLI_OSC94 here: unset',
    );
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
