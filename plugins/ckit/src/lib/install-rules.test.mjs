// Run: node --test src/lib/install-rules.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  canPrompt,
  detectInstall,
  feedsDownload,
  INSTALL_WORD,
  installVerdict,
  isQuery,
  managedCall,
  PACKAGE_SPEC,
  packageName,
} from './install-rules.mjs';
import { parseShell } from './shell.mjs';

const words = (command) => parseShell(command).at(-1).argv;
const detect = (command, context) => {
  const [head, ...args] = words(command);
  return detectInstall(head.text, args, context);
};
const kind = (command, context) => detect(command, context)?.kind ?? null;
const WHY = 'vitest needs a DOM and none is installed';

describe('detectInstall', () => {
  test('ckit installs add and keep carry the packages and the reason', () => {
    assert.deepEqual(detect(`ckit installs add left-pad@1.3.0 jsdom --why "${WHY}"`), {
      kind: 'add',
      tool: 'ckit installs add',
      family: 'ckit',
      project: false,
      why: WHY,
      specs: ['left-pad@1.3.0', 'jsdom'],
      names: ['left-pad', 'jsdom'],
      dynamic: false,
    });
    const project = detect(`ckit installs add --project jsdom --why="${WHY}" --session abc`);
    assert.deepEqual([project.project, project.why, project.specs], [true, WHY, ['jsdom']]);
    assert.equal(detect('ckit installs keep jsdom --why "used by every test run"').kind, 'keep');
    assert.equal(detect('ckit installs add jsdom --why "$REASON"').why, '');
    assert.equal(detect('ckit installs add $PKG --why "x"').dynamic, true);
    assert.deepEqual(
      [detect('ckit installs remove jsdom --forget')].map((found) => [found.kind, found.names]),
      [['remove', ['jsdom']]],
    );
    for (const command of [
      'ckit installs list',
      'ckit installs add --help',
      'ckit guard status',
      'ckit verify',
    ])
      assert.equal(kind(command), null, command);
  });

  test('project dependency commands', () => {
    for (const command of [
      'npm install',
      'npm ci',
      'npm i zod',
      'npm update',
      'pnpm install',
      'pnpm add -D zod',
      'pnpm --filter web add zod',
      'pn add zod',
      'yarn',
      'yarn --frozen-lockfile',
      'yarn add zod',
      'bun install',
      'bun add zod',
      'pip install -r requirements.txt',
      'pip install -e .',
      'cargo add serde',
      'go get example.com/x/y',
    ])
      assert.equal(kind(command), 'project', command);
    assert.deepEqual(detect('pnpm add -D @types/node@22 zod').names, ['@types/node', 'zod']);
    assert.deepEqual(detect('npm ci').names, []);
  });

  test('machine-wide, user and system installs name their removal', () => {
    assert.deepEqual(
      ['npm i -g cowsay@1.5', 'pnpm add -g cowsay', 'bun add -g cowsay', 'yarn global add cowsay']
        .map(detect)
        .map((found) => [found.kind, found.remove]),
      [
        ['global', 'npm rm -g cowsay'],
        ['global', 'pnpm remove -g cowsay'],
        ['global', 'bun remove -g cowsay'],
        ['global', 'yarn global remove cowsay'],
      ],
    );
    assert.equal(kind('npm install --location=global cowsay'), 'global');
    const pip = detect('pip3 install requests==2.0');
    assert.deepEqual(
      [pip.kind, pip.names, pip.remove],
      ['user', ['requests'], 'pip3 uninstall -y requests'],
    );
    assert.equal(detect('python3 -m pip install -U requests').remove, null);
    assert.equal(detect('cargo install ripgrep').remove, 'cargo uninstall ripgrep');
    assert.equal(
      detect('go install golang.org/x/tools/gopls@latest').remove,
      'rm "$(go env GOPATH)/bin/gopls"',
    );
    assert.equal(detect('gem install -v 7.1 rails').remove, 'gem uninstall -x rails');
    const apt = detect('apt-get install -y jq=1.6 curl');
    assert.deepEqual([apt.kind, apt.remove], ['system', 'sudo apt-get remove -- jq curl']);
    assert.equal(kind('snap install --classic code'), 'system');
    assert.equal(kind('brew install jq'), 'user');
  });

  test('Homebrew: whatever fetches packages, with the command that takes them away', () => {
    for (const [command, names, remove] of [
      ['brew install --cask iterm2 jq', ['iterm2', 'jq'], 'brew uninstall iterm2 jq'],
      ['brew install node@20', ['node@20'], 'brew uninstall node@20'],
      ['brew reinstall jq', ['jq'], 'brew uninstall jq'],
      ['brew tap user/repo', ['user/repo'], 'brew untap user/repo'],
      ['brew tap user/repo https://example.com/x.git', ['user/repo'], 'brew untap user/repo'],
      ['brew upgrade', [], null],
      ['brew upgrade jq', ['jq'], null],
      ['brew bundle', [], null],
      ['brew bundle install --file ./Brewfile', [], null],
      ['brew bundle --file=./Brewfile', [], null],
    ]) {
      const found = detect(command);
      assert.deepEqual(
        [found?.kind, found?.names, found?.remove],
        ['user', names, remove],
        command,
      );
    }
    assert.equal(detect('brew install "$FORMULA"').dynamic, true);
  });

  test('MacPorts, the App Store and the installers of macOS itself', () => {
    const port = detect('port install jq +universal');
    assert.deepEqual(
      [port.kind, port.names, port.remove],
      ['system', ['jq'], 'sudo port uninstall jq'],
    );
    assert.deepEqual(
      [detect('mas install 497799835').kind, detect('mas upgrade').remove],
      ['user', null],
    );
    for (const command of [
      'port upgrade outdated',
      'mas get 497799835',
      'mas lucky xcode',
      'installer -pkg ./tool.pkg -target /',
      'softwareupdate -i -a',
      'softwareupdate -ia',
      'softwareupdate --install --recommended',
      'softwareupdate --download --all',
      'softwareupdate --fetch-full-installer --full-installer-version 15.5',
      'softwareupdate --install-rosetta --agree-to-license',
      'xcode-select --install',
    ])
      assert.ok(kind(command), command);
  });

  test('one-off runners name the package they would download', () => {
    const npx = detect('npx -y cowsay@1.5 hi');
    assert.deepEqual(
      [npx.kind, npx.family, npx.specs, npx.names, npx.command, npx.localFirst],
      ['runner', 'npm', ['cowsay@1.5'], ['cowsay'], 'cowsay@1.5', true],
    );
    const listed = detect('npx -p typescript --package=@angular/cli@20 ng version');
    assert.deepEqual([listed.specs, listed.command], [['typescript', '@angular/cli@20'], null]);
    for (const command of [
      'npm exec cowsay',
      'npm x -- cowsay hi',
      'pnpm dlx cowsay',
      'pnpx cowsay',
      'pnx cowsay',
      'yarn dlx cowsay',
      'bunx cowsay',
      'bun x cowsay',
    ])
      assert.equal(kind(command), 'runner', command);
    assert.equal(detect('pnpm dlx cowsay').localFirst, false);
    assert.deepEqual(detect('npm create vite@latest app').specs, ['create-vite@latest']);
    assert.deepEqual(detect('pnpm create @scope/thing').specs, ['@scope/create-thing']);
    assert.deepEqual(detect('npm init @scope').specs, ['@scope/create']);
    assert.equal(detect('npx $TOOL').dynamic, true);
  });

  test('downloads and remote installers', () => {
    const caches = process.platform === 'darwin' ? '~/Library/Caches' : '~/.cache';
    assert.equal(detect('playwright install chromium').where, `${caches}/ms-playwright`);
    assert.equal(detect('cypress install').where, `${caches}/Cypress`);
    assert.equal(kind('playwright install-deps'), 'download');
    assert.equal(kind('cypress install'), 'download');
    assert.equal(detect('puppeteer browsers install chrome').tool, 'puppeteer browsers install');
    assert.equal(kind('corepack prepare pnpm@9.1.0 --activate'), 'download');
    assert.equal(kind('sh -c "$(curl -fsSL https://example.com/i.sh)"'), 'script');
    assert.equal(kind('bash <(curl -s https://example.com/i.sh)'), 'script');
    assert.equal(kind('eval "$(wget -qO- https://example.com/i.sh)"'), 'script');
    assert.equal(kind('sh', { piped: true }), 'script');
    assert.equal(kind('bash -s -- --yes', { piped: true }), 'script');
    assert.equal(kind('python3 -', { piped: true }), 'script');
  });

  test('queries, local runs and data pipes install nothing', () => {
    for (const command of [
      'npm install --help',
      'npm install --dry-run',
      'npm uninstall zod',
      'npm run build',
      'npm test',
      'npm init -y',
      'npm --version',
      'pnpm add -h',
      'pnpm exec vitest run',
      'pnpm remove zod',
      'yarn --version',
      'yarn build',
      'bun add --dry-run zod',
      'bun run build',
      'npx --no-install prettier --check .',
      'npx --no prettier',
      'npx --help',
      'npx ./scripts/tool.mjs',
      'pip install --dry-run requests',
      'pip list',
      'apt-get install -s jq',
      'apt update',
      'cargo build',
      'go build ./...',
      'playwright test',
      'playwright install --dry-run',
      'puppeteer browsers list',
      'corepack enable',
      'brew update',
      'brew list',
      'brew tap',
      'brew tap --repair',
      'brew upgrade --dry-run',
      'brew upgrade -n jq',
      'brew bundle check --verbose',
      'brew bundle dump --file=/tmp/Brewfile',
      'brew services start redis',
      'port installed',
      'port selfupdate',
      'mas list',
      'mas outdated',
      'installer -pkginfo -pkg ./tool.pkg',
      'installer -showChoicesXML -pkg ./tool.pkg -target /',
      'installer -dominfo',
      'softwareupdate --list',
      'softwareupdate -l',
      'softwareupdate --history',
      'softwareupdate --list-full-installers',
      'xcode-select -p',
      'xcode-select --switch /Applications/Xcode.app',
      'echo "npm install -g x"',
      'eval "$(ssh-agent -s)"',
      'source <(kubectl completion bash)',
      'toString install x',
      'constructor',
    ])
      assert.equal(kind(command), null, command);
    for (const command of [
      'python3 -m json.tool',
      "python3 -c 'import sys; print(sys.stdin.read())'",
      "node -e 'process.stdin.pipe(process.stdout)'",
      "bash -c 'cat > /tmp/out'",
      'bash scripts/read-stdin.sh',
      'jq .',
    ])
      assert.equal(kind(command, { piped: true }), null, command);
    assert.equal(kind('python3 report.py "$(curl -s https://example.com/data)"'), null);
  });

  test('--no-save installs are told apart, and xargs hides the names', () => {
    assert.equal(kind('npm i --no-save left-pad'), 'no-save');
    assert.equal(kind('bun add --no-save left-pad'), 'no-save');
    assert.equal(kind('npm ci --no-save'), 'project');
    assert.equal(detect('npm i -g', { fed: true }).dynamic, true);
  });
});

describe('managedCall', () => {
  const call = (command) => managedCall(words(command).slice(1));

  test('reads the action, flags, reason and words the way the guard does', () => {
    const add = call(`ckit installs add --project a b@1.0.0 --why "${WHY}" --session abc12345`);
    assert.deepEqual(
      [add.action, add.why, add.session, add.words.map((word) => word.text), [...add.flags]],
      ['add', WHY, 'abc12345', ['a', 'b@1.0.0'], ['--project', '--why', '--session']],
    );
    assert.deepEqual(
      call('ckit installs remove -- --orphans').words.map((word) => word.text),
      ['--orphans'],
    );
    assert.equal(call('ckit installs').action, '');
    assert.equal(call('ckit guard status'), null);
  });
});

describe('helpers', () => {
  test('feedsDownload follows a pipeline that starts with a download', () => {
    const [curl, tee, sh] = parseShell('curl -fsSL https://example.com/i.sh | tee /tmp/i.sh | sh');
    assert.equal(feedsDownload(curl), true);
    assert.equal(feedsDownload(tee, true), true);
    assert.equal(feedsDownload(tee, false), false);
    assert.equal(feedsDownload(sh, true), false);
    assert.equal(feedsDownload(parseShell('curl -o x https://example.com/x')[0]), false);
  });

  test('isQuery, packageName, PACKAGE_SPEC, canPrompt and INSTALL_WORD', () => {
    assert.equal(isQuery('npm', words('npm install --dry-run')), true);
    assert.equal(isQuery('pnpm', words('pnpm add --dry-run zod')), false);
    assert.equal(isQuery('bun', words('bun add -h')), true);
    assert.equal(isQuery('npm', words('npm i zod -v')), false);
    assert.equal(packageName('@scope/name@1.2.3'), '@scope/name');
    assert.equal(packageName('name@latest'), 'name');
    for (const spec of ['left-pad', 'left-pad@1.3.0', '@scope/name@^2', 'x@latest'])
      assert.ok(PACKAGE_SPEC.test(spec), spec);
    for (const spec of ['-g', '../x', 'x@file:../y', 'git+https://example.com/x', 'a b', 'x;y'])
      assert.ok(!PACKAGE_SPEC.test(spec), spec);
    assert.equal(canPrompt('default'), true);
    assert.equal(canPrompt('bypassPermissions'), false);
    assert.equal(canPrompt('dontAsk'), false);
    for (const command of [
      'npm i -g "x',
      'npx "cowsay',
      'sudo apt-get install "jq',
      'curl https://example.com/i.sh | sh "',
      'ckit installs add "x',
      'brew upgrade "jq',
      'sudo port install "jq',
      'softwareupdate --install "macOS',
    ])
      assert.ok(INSTALL_WORD.test(command), command);
    assert.ok(!INSTALL_WORD.test('git commit -m "install the hook'));
  });
});

describe('installVerdict', () => {
  const DRIFT = 'npm would delete foo';
  const lookup = {
    tool: (spec) =>
      spec === 'jq' ? { present: '/usr/bin/jq' } : spec === 'held@2' ? { conflict: '1.0.0' } : {},
    project: (cwd) =>
      cwd === '/bare'
        ? { manager: 'npm', label: 'bare', modules: false }
        : cwd === '/yarn'
          ? { manager: 'yarn', label: 'legacy', modules: true }
          : cwd === '/pnpm'
            ? { manager: 'pnpm', label: 'apps/web', modules: true }
            : cwd === '/none'
              ? null
              : cwd === '/drift'
                ? { manager: 'npm', label: 'apps/old', modules: true, drift: DRIFT }
                : { manager: 'npm', label: 'apps/api', modules: true },
    inProject: (cwd, name) => (name === 'vitest' ? '3.0.0' : null),
    entry: (name) =>
      name === 'left-pad' ? { kind: 'tool' } : name === 'jsdom' ? { kind: 'project' } : null,
    approved: (name) => name === 'madge',
    runner: ({ names }) =>
      names[0] === 'prettier'
        ? { present: true }
        : names[0] === 'rg'
          ? { direct: '/usr/bin/rg' }
          : {},
  };
  const verdict = (command, options = {}, cwd = '/npm') => {
    const found = detect(command, options.context);
    return installVerdict(found ? [{ ...found, cwd }] : [], { lookup, ...options });
  };

  test('a temporary tool is one prompt that quotes the reason', () => {
    const result = verdict(`ckit installs add left-pad --why "${WHY}"`);
    assert.equal(result.decision, 'ask');
    assert.match(result.reason, /^TEMPORARY install: left-pad\. Why: "vitest needs a DOM/);
    assert.match(result.reason, /removed after the run together with its download cache/);
    assert.deepEqual(result.notes, []);
  });

  test('a temporary project package says what happens to the project files', () => {
    const npm = verdict(`ckit installs add --project jsdom --why "${WHY}"`);
    assert.match(npm.reason, /TEMPORARY install: jsdom into node_modules of apps\/api \(npm\)/);
    assert.match(npm.reason, /package\.json and the lockfile are not touched/);
    const pnpm = verdict(`ckit installs add --project jsdom --why "${WHY}"`, {}, '/pnpm');
    assert.match(pnpm.reason, /restored when it is removed/);
    assert.match(pnpm.reason, /pnpm store prune/);
  });

  test('refusals: no reason, odd specs, present already, unsupported project', () => {
    const denied = (command, pattern, cwd) => {
      const result = verdict(command, {}, cwd);
      assert.equal(result.decision, 'deny', command);
      assert.match(result.reason, pattern, command);
    };
    denied('ckit installs add left-pad', /say why/);
    denied('ckit installs add left-pad --why "short"', /say why/);
    denied(`ckit installs add --why "${WHY}"`, /name the package/);
    denied(`ckit installs add ./local.tgz --why "${WHY}"`, /registry packages only/);
    denied(`ckit installs add $PKG --why "${WHY}"`, /name the packages literally/);
    denied(`ckit installs add jq --why "${WHY}"`, /already on this machine \(\/usr\/bin\/jq\)/);
    denied(`ckit installs add held@2 --why "${WHY}"`, /held 1\.0\.0 is already in ckit's tool/);
    denied(`ckit installs add --project vitest --why "${WHY}"`, /vitest is already installed/);
    denied(`ckit installs add --project jsdom --why "${WHY}"`, /are not installed/, '/bare');
    denied(`ckit installs add --project jsdom --why "${WHY}"`, /legacy uses yarn/, '/yarn');
    denied(`ckit installs add --project jsdom --why "${WHY}"`, /no package\.json/, '/none');
    denied(
      `ckit installs add --project jsdom --why "${WHY}"`,
      /in apps\/old, npm would delete foo\. A temporary install must not change anything else/,
      '/drift',
    );
    denied('npm i --no-save left-pad', /ckit installs add --project left-pad/);
    const fed = installVerdict([detect('npm i -g', { fed: true })], { lookup });
    assert.deepEqual([fed.decision, /xargs/.test(fed.reason)], ['deny', true]);
  });

  test('keeping goes through the user and says what it means', () => {
    assert.equal(verdict('ckit installs keep unknown --why "needed again"').decision, null);
    assert.equal(verdict('ckit installs keep left-pad').decision, 'deny');
    const tool = verdict('ckit installs keep left-pad --why "every release run pads the table"');
    assert.equal(tool.decision, 'ask');
    assert.match(tool.reason, /^Claude proposes to KEEP left-pad after this task/);
    assert.match(tool.reason, /stays in ckit's tool folder/);
    const mixed = verdict('ckit installs keep left-pad jsdom --why "both are used by the suite"');
    assert.match(mixed.reason, /tool folder for later sessions; a project package becomes/);
  });

  test('removing what the user approved to stay asks; temporary installs just go', () => {
    assert.equal(verdict('ckit installs remove').decision, null);
    assert.equal(verdict('ckit installs remove left-pad --orphans').decision, null);
    const kept = verdict('ckit installs remove left-pad madge');
    assert.equal(kept.decision, 'ask');
    assert.match(kept.reason, /^Claude wants to REMOVE madge, which you approved to stay/);
    assert.equal(verdict('ckit installs remove madge --forget').decision, 'ask');
    assert.equal(verdict('ckit installs remove $NAME').decision, 'deny');
    assert.equal(verdict('ckit installs remove madge', { mode: 'dontAsk' }).decision, 'deny');
  });

  test('runners: present, on PATH, or a download that stays', () => {
    assert.equal(verdict('npx prettier --check .').decision, null);
    const direct = verdict('npx rg foo');
    assert.equal(direct.decision, 'deny');
    assert.match(direct.reason, /rg is already on this machine \(\/usr\/bin\/rg\); run `rg …`/);
    const stays = verdict('npx cowsay hi');
    assert.equal(stays.decision, 'ask');
    assert.match(stays.reason, /^STAYS on this machine: `npx cowsay` downloads cowsay/);
    assert.match(stays.reason, /ckit installs remove cowsay/);
    assert.deepEqual(stays.notes, [
      {
        kind: 'runner',
        tool: 'npx',
        family: 'npm',
        names: ['cowsay'],
        specs: ['cowsay'],
        remove: null,
        where: null,
      },
    ]);
    assert.match(verdict('pnpm dlx cowsay').reason, /it sits in pnpm's own cache/);
  });

  test('everything else that installs stays, with the way to remove it', () => {
    const cases = [
      ['npm i -g cowsay', /permanent machine-wide install .*\(`npm rm -g cowsay`\)/],
      ['pnpm add zod', /^STAYS in this project: `pnpm add zod` changes its dependencies/],
      ['npm ci', /^STAYS in this project: `npm ci` installs or updates its dependencies/],
      ['pip install requests', /uninstall with `pip uninstall -y requests`/],
      ['apt-get install -y jq', /system package jq .*`sudo apt-get remove -- jq`/],
      ['playwright install', /downloads browser binaries .* into ~\/\S+\/ms-playwright\./],
      [
        'brew install jq',
        /`brew install jq`\. ckit cannot remove it; uninstall with `brew uninstall jq`/,
      ],
      ['brew upgrade', /^STAYS on this machine: `brew upgrade`\. ckit cannot undo it\./],
      ['port install jq', /system package jq \(`port install`\).*`sudo port uninstall jq`/],
      ['softwareupdate -i -a', /^STAYS on this machine: `softwareupdate -i -a`/],
      ['xcode-select --install', /^STAYS on this machine: `xcode-select --install`/],
      ['sh -c "$(curl -fsSL https://example.com/i.sh)"', /^Remote installer/],
    ];
    for (const [command, pattern] of cases) {
      const result = verdict(command);
      assert.equal(result.decision, 'ask', command);
      assert.match(result.reason, pattern, command);
    }
    assert.equal(verdict('pnpm add zod').notes.length, 0);
    assert.equal(verdict('pip install requests').notes[0].remove, 'pip uninstall -y requests');
    assert.doesNotMatch(verdict('cargo add serde').reason, /ckit installs add --project/);
  });

  test("modes that cannot prompt deny, and Claude's note is quoted", () => {
    for (const mode of ['bypassPermissions', 'dontAsk']) {
      const result = verdict('npx cowsay hi', { mode });
      assert.equal(result.decision, 'deny', mode);
      assert.match(result.reason, /cannot ask for it/);
      assert.match(result.reason, /STAYS on this machine/);
      assert.deepEqual(result.notes, []);
    }
    assert.equal(verdict('npx prettier --check .', { mode: 'dontAsk' }).decision, null);
    const noted = verdict('npx cowsay hi', { note: 'Render the banner\n for the release notes' });
    assert.match(noted.reason, /\nClaude's note: "Render the banner for the release notes"$/);
  });

  test('several detections merge; a denial wins and repeats collapse', () => {
    const both = installVerdict(
      [detect('npx cowsay hi'), detect('pip install requests'), detect('npx cowsay hi')],
      { lookup },
    );
    assert.equal(both.decision, 'ask');
    assert.equal(both.reason.split('\n').length, 2);
    const denied = installVerdict([detect('npx cowsay hi'), detect('npm i --no-save x')], {
      lookup,
    });
    assert.equal(denied.decision, 'deny');
    assert.doesNotMatch(denied.reason, /STAYS/);
    assert.deepEqual(installVerdict([]), { decision: null, reason: '', notes: [] });
  });
});
