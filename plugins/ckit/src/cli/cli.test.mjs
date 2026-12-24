// Run: node --test src/cli/cli.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasProc } from '../lib/procfs.mjs';
import { isAlive } from '../lib/scope.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-cli-')));
const repo = path.join(base, 'repo');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('add', '.');
git('commit', '-q', '-m', 'init');
fs.writeFileSync(path.join(repo, 'src', 'a.ts'), '// Tạm thời\nexport const a = 1;\n');
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// Guarded commands queue on free memory; these budgets let them start on a small or busy machine.
const guardConfig = path.join(base, 'guard.json');
const budgets = { default: { reserve: 1 }, typecheck: { reserve: 1 } };
fs.writeFileSync(guardConfig, JSON.stringify({ memoryGuard: { floorMB: 0, budgets } }));
// `ckit doctor` reads the Claude settings and herdr's config; inside a session, and in a herdr
// pane, the variables name the real ones.
const claude = path.join(base, 'claude');
fs.mkdirSync(claude);
const env = {
  ...process.env,
  CLAUDE_CONFIG_DIR: claude,
  HERDR_CONFIG_PATH: path.join(base, 'herdr.toml'),
  CLAUDE_KIT_ROOT: repo,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: guardConfig,
  CLAUDE_KIT_NO_SYSTEMD: '1',
  CLAUDE_KIT_INSTALL_POLICY: '',
  CLAUDE_KIT_SPEED_POLICY: '',
  CLAUDE_KIT_SESSION_QUEUE: '',
  CLAUDE_KIT_QUEUE_WAIT_MS: '',
  CLAUDE_CODE_SUBAGENT_EFFORT: '',
  CLAUDE_SESSION_ID: '',
};
const ckitIn = (extra, ...args) => {
  const options = { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' };
  const run = spawnSync(process.execPath, [bin, ...args], options);
  return { code: run.status, out: run.stdout, err: run.stderr };
};
const ckit = (...args) => ckitIn({}, ...args);
// The git rules read the repository: what the machine's own git config sets must not reach them.
const ownGit = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('ckit', () => {
  test('--help and unknown commands', () => {
    const help = ckit('--help');
    assert.equal(help.code, 0);
    assert.match(help.out, /verify/);
    assert.match(help.out, /guard/);
    assert.match(help.out, /^ {2}installs\s+Install what a task is missing/m);
    assert.match(help.out, /^ {2}cache\s+Show what Claude Code and other agents keep on disk/m);
    assert.match(help.out, /^ {2}usage\s+Show where the tokens went: by day, model, effort/m);
    assert.equal(ckit('bogus').code, 2);
    assert.match(ckit('--version').out, /\d+\.\d+\.\d+/);
  });

  // Node before 20.10 refuses a file without an extension in a "type": "module" package.
  test('the entry script is CommonJS, so every Node 20 can start it', () => {
    const manifest = fileURLToPath(new URL('../../package.json', import.meta.url));
    assert.notEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')).type, 'module');
    assert.doesNotMatch(fs.readFileSync(bin, 'utf8'), /^\s*(import|export)\s/m);
  });

  test('policy applies the git rules of working-branches', () => {
    const judge = (...args) => ckitIn(ownGit, 'policy', '--git', 'working-branches', ...args);
    const unasked = judge('git add README.md');
    assert.equal(unasked.code, 1);
    assert.match(
      unasked.out,
      /^ask {3}git add README\.md\n {6}The user's message for this turn did not ask for a git operation/m,
    );
    const asked = judge('--requested', 'git add README.md', 'git status');
    assert.equal(asked.code, 0);
    assert.match(asked.out, /^allow git add README\.md$/m);
    // The fixture stands on `main`, which is protected whoever asked.
    const commit = judge('--requested', 'git commit -m x');
    assert.equal(commit.code, 2);
    assert.match(
      commit.out,
      /^deny {2}git commit -m x\n {6}git commit would add a commit to protected branch "main"/m,
    );
    const silent = judge('--mode', 'bypassPermissions', 'git add README.md');
    assert.equal(silent.code, 2);
    assert.match(silent.out, /permission mode \(bypassPermissions\) cannot ask the user/);
    const unknown = ckit('policy', '--git', 'working', 'git status');
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /--git takes readonly, working-branches, allow/);
  });

  test('doctor names the git mode, the protected branches and a remote without a default', () => {
    const working = { ...ownGit, CLAUDE_KIT_GIT_POLICY: 'working-branches' };
    const here = ckitIn(working, 'doctor');
    assert.match(here.out, /^policy\.git working-branches · policy\.installs ask/m);
    assert.match(
      here.out,
      /^protected branches main, master, develop, dev, staging, production, release\/\*, deploy\/\*$/m,
    );
    assert.doesNotMatch(here.out, /has no default branch on record/);
    // What a commit of Claude has to keep to, and Claude Code's own setting beside it.
    assert.match(
      here.out,
      /^commit rules · message `type\(scope\): subject` with the type one of feat, fix, .* · agent lines refused · leaks ask · public hosts github\.com$/m,
    );
    const settings = path.join(claude, 'settings.json');
    assert.ok(here.out.includes(`\n  attribution not set: `), here.out);
    assert.ok(here.out.includes(`install.sh turns it off · ${settings}\n`), here.out);
    fs.writeFileSync(settings, JSON.stringify({ attribution: { commit: '', pr: '' } }));
    try {
      const off = ckitIn(working, 'doctor').out;
      assert.ok(off.includes(`\n  attribution off: Claude Code asks for no line`), off);
    } finally {
      fs.rmSync(settings);
    }
    const other = path.join(base, 'other');
    spawnSync('git', ['init', '-q', '-b', 'trunk', other]);
    spawnSync('git', ['-C', other, 'remote', 'add', 'upstream', repo]);
    const hinted = ckitIn({ ...working, CLAUDE_KIT_ROOT: other }, 'doctor');
    assert.match(
      hinted.out,
      /^ {2}remote upstream has no default branch on record, .*: git remote set-head upstream --auto$/m,
    );
    const typo = ckitIn({ CLAUDE_KIT_GIT_POLICY: 'working' }, 'doctor');
    assert.match(typo.out, /^policy\.git readonly \("working" is not a mode\) · /m);
    assert.doesNotMatch(typo.out, /^protected branches/m);
    assert.doesNotMatch(typo.out, /^commit rules/m);
  });

  test('policy judges commands like the hook', () => {
    const push = ckit('policy', '--git', 'readonly', 'git push');
    assert.equal(push.code, 2);
    assert.match(push.out, /^deny\s+git push/m);
    assert.match(ckit('policy', 'vitest').out, /^deny/m);
    assert.match(ckit('policy', 'vitest run src/a.test.ts').out, /^(allow|ask)/m);
    const fine = ckit('policy', 'git status', 'ls');
    assert.equal(fine.code, 0);
    assert.match(fine.out, /^allow\s+git status/m);
    assert.match(ckit('policy', '--git', 'allow', 'git commit -m x').out, /^allow/m);
  });

  test('policy applies the install rules the way the hook does', () => {
    const runner = ckit('policy', 'npx ckit-absent-tool hi');
    assert.equal(runner.code, 1);
    assert.match(runner.out, /^ask {3}npx ckit-absent-tool hi\n {6}STAYS on this machine/m);
    const silent = ckit('policy', '--mode', 'bypassPermissions', 'npx ckit-absent-tool hi');
    assert.equal(silent.code, 2);
    assert.match(
      silent.out,
      /^deny {2}npx ckit-absent-tool hi\n {6}install-guard: this needs the user's consent/m,
    );
    const off = ckit('policy', '--installs', 'allow', 'npx ckit-absent-tool hi');
    assert.equal(off.code, 0);
    assert.match(off.out, /^allow npx ckit-absent-tool hi$/m);
    assert.match(
      ckit('policy', 'npm i --no-save left-pad').out,
      /^deny {2}npm i --no-save left-pad\n {6}install-guard: do not install into node_modules by hand/m,
    );
    assert.match(ckit('policy', 'ckit installs remove').out, /^allow/m);
  });

  test('doctor lists the choices of the speed policy that are set', () => {
    const file = path.join(base, 'speed.json');
    const speedPolicy = { planEffort: 'xhigh', exploreModel: 'sonnet', clearContextTokens: 250000 };
    fs.writeFileSync(file, JSON.stringify({ speedPolicy }));
    const set = { CLAUDE_KIT_CONFIG: file, CLAUDE_CODE_SUBAGENT_EFFORT: 'high' };
    const doctor = ckitIn(set, 'doctor');
    assert.equal(doctor.code, 0, doctor.err);
    assert.ok(
      doctor.out.includes(
        '\nspeedPolicy true · effort note true · plans at effort xhigh · searches on sonnet · clear-context note from 250000 tokens · agents at effort high (CLAUDE_CODE_SUBAGENT_EFFORT)\n',
      ),
      doctor.out,
    );
  });

  test('doctor and map describe the fixture repository', () => {
    const doctor = ckit('doctor');
    assert.equal(doctor.code, 0, doctor.err);
    assert.match(doctor.out, /root .*repo \(git\)/);
    assert.match(doctor.out, /policy\.git working-branches · policy\.installs ask/);
    assert.ok(
      doctor.out.includes(
        '\nspeedPolicy true · effort note true · plans at effort not set · agents at the effort of the session (CLAUDE_CODE_SUBAGENT_EFFORT not set)\n',
      ),
    );
    assert.ok(
      doctor.out.includes(
        '\nsessionQueue true · release pushed · acceptEdits, auto, bypassPermissions, dontAsk and headless runs work two at a time · a call waits 45 min at a time · nobody in the queue\n',
      ),
    );
    assert.match(
      doctor.out,
      /^herdr profile (none \(herdr is not on this machine\)|not applied · 0 of 7 keys in place · .+herdr\.toml)$/m,
    );
    const map = ckit('map');
    assert.equal(map.code, 0, map.err);
    assert.match(map.out, /^branch main/m);
    assert.match(map.out, /references: none/);
    assert.match(ckit('map', 'refs').out, /no reference notes/);
  });

  test('doctor names an advisor that Claude Code stops consulting, and is silent without one', () => {
    assert.doesNotMatch(ckit('doctor').out, /advisor|model preset/);
    const advised = path.join(base, 'claude-advised');
    const settings = path.join(advised, 'settings.json');
    fs.mkdirSync(advised);
    fs.writeFileSync(settings, '{ "model": "haiku", "advisorModel": "opus" }\n');
    const { code, out } = ckitIn({ CLAUDE_CONFIG_DIR: advised }, 'doctor');
    assert.equal(code, 0);
    const line = out.split('\n').find((text) => text.startsWith('advisorModel '));
    assert.ok(line.startsWith(`advisorModel opus · ${settings} · Claude Code's advisor is `), out);
    assert.match(
      line,
      /off from 2027-01-05 UTC, or from 2027-01-20 .* Choose one model with \/model$/,
    );
    // An empty value names no advisor, and a file that is no JSON object says nothing of one.
    for (const content of ['{ "advisorModel": "" }', '{ "advisorModel": null }', '[]']) {
      fs.writeFileSync(settings, content);
      const other = ckitIn({ CLAUDE_CONFIG_DIR: advised }, 'doctor');
      assert.deepEqual([other.code, /advisorModel /.test(other.out)], [0, false], content);
    }
  });

  test('config init writes the per-project file outside the repository', () => {
    const init = ckit('config', 'init', '--from', 'vite');
    assert.equal(init.code, 0, init.err);
    const file = ckit('config', 'path').out.trim();
    assert.ok(file.startsWith(path.join(base, 'config')), file);
    assert.ok(fs.existsSync(file));
    assert.match(ckit('config', 'show').out, /"adapter": "vite"/);
    assert.match(ckit('verify', '--dry-run', '--files', 'src/a.ts').out, /adapter vite/);
    fs.rmSync(file);
    assert.equal(
      spawnSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], {
        encoding: 'utf8',
      }).stdout,
      '?? src/a.ts\n',
    );
  });

  test('config init --shared and map init --shared serve every clone of the repository', () => {
    const [main, clone, loose] = ['shared-main', 'shared-v2', 'loose'].map((name) => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir);
      return dir;
    });
    for (const dir of [main, clone]) {
      spawnSync('git', ['init', '-q', '-b', 'main', dir]);
      spawnSync('git', ['-C', dir, 'config', 'remote.origin.url', 'git@example.com:team/app.git']);
    }
    const at = (root, ...args) => {
      const run = spawnSync(process.execPath, [bin, ...args], {
        cwd: root,
        env: { ...env, CLAUDE_KIT_ROOT: root },
        encoding: 'utf8',
      });
      return { code: run.status, out: run.stdout, err: run.stderr };
    };
    const repos = path.join(base, 'config', 'repos');
    const shared = path.join(repos, '3e38f6e889b5.json');
    const init = at(main, 'config', 'init', '--shared', '--from', 'vite');
    assert.equal(init.code, 0, init.err);
    assert.ok(init.out.endsWith('for every checkout of remote:example.com/team/app\n'), init.out);
    assert.equal(at(clone, 'config', 'path', '--shared').out.trim(), shared);
    assert.equal(
      JSON.parse(fs.readFileSync(shared, 'utf8')).$repository,
      'remote:example.com/team/app',
    );
    assert.ok(at(clone, 'config', 'show').out.includes(`loaded  ${shared}\n`));
    assert.match(at(clone, 'config', 'show').out, /"adapter": "vite"/);
    assert.doesNotMatch(ckit('config', 'show').out, /"adapter": "vite"/);
    assert.equal(at(clone, 'config', 'init', '--shared').code, 1);

    // The file of one path is read later, so it wins in that checkout and only there.
    assert.equal(at(main, 'config', 'init', '--from', 'next').code, 0);
    const again = at(main, 'config', 'init', '--shared', '--from', 'vite', '--force');
    assert.match(again.out, /also exists and overrides it for .*shared-main\n$/);
    assert.match(at(main, 'config', 'show').out, /"adapter": "next"/);
    assert.match(at(clone, 'config', 'show').out, /"adapter": "vite"/);

    const notes = at(clone, 'map', 'init', '--shared');
    assert.equal(notes.code, 0, notes.err);
    assert.ok(at(main, 'map', 'refs').out.includes(path.join(repos, '3e38f6e889b5', 'map')));
    assert.match(ckit('map', 'refs').out, /no reference notes/);
    assert.equal(at(main, 'map', 'init', '--shared', '--into-project').code, 2);
    assert.equal(at(loose, 'config', 'path', '--shared').code, 1);
    assert.equal(at(loose, 'config', 'init', '--shared').code, 1);
    assert.equal(at(loose, 'map', 'init', '--shared').code, 1);
    fs.rmSync(at(main, 'config', 'path').out.trim());
    fs.rmSync(repos, { recursive: true });
  });

  test('map init keeps notes out of the repository', () => {
    const init = ckit('map', 'init');
    assert.equal(init.code, 0, init.err);
    assert.match(init.out, /wrote overview\.md, catalogue\.md, known-issues\.md/);
    assert.match(ckit('map', 'refs').out, /overview\.md/);
    const local = ckit('map', 'init', '--into-project');
    assert.equal(local.code, 0, local.err);
    assert.ok(fs.existsSync(path.join(repo, '.claude', 'project-map', 'overview.md')));
    assert.match(
      fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'),
      /^\.claude\/project-map\/$/m,
    );
    assert.equal(
      spawnSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], {
        encoding: 'utf8',
      }).stdout,
      '?? src/a.ts\n',
    );
  });

  test('verify --dry-run reports the adapter and skips without running tools', () => {
    const run = ckit('verify', '--dry-run', '--files', 'src/a.ts');
    assert.equal(run.code, 1, run.out + run.err);
    assert.match(run.out, /1 changed file\(s\): src\/a\.ts \(added\)/);
    assert.match(run.out, /adapter node/);
    assert.match(run.out, /\[FAIL\] comments: 1 issue/);
    assert.match(run.out, /\[skip\] types/);
    assert.match(run.out, /\[skip\] tests/);
    const clean = ckit('verify', '--dry-run', '--files', 'README.md');
    assert.equal(clean.code, 0, clean.out + clean.err);
    assert.match(clean.out, /no content changes/);
    const nothing = ckit('verify');
    assert.equal(nothing.code, 0);
    assert.match(nothing.out, /nothing recorded/);
  });

  test('guard run finishes for an instant job and prints the summary', () => {
    const run = ckit('guard', 'run', '--label', 'default', '--', 'true');
    assert.equal(run.code, 0, run.out + run.err);
    assert.match(run.out, /default started/);
    assert.match(run.out, /default exit 0 in \d+s/);
  });

  test('guard run measures what the job held', () => {
    const job = [process.execPath, '-e', 'setTimeout(() => {}, 2500)'];
    const run = ckit('guard', 'run', '--label', 'default', '--', ...job);
    assert.equal(run.code, 0, run.out + run.err);
    assert.match(run.out, /peak [1-9]/);
  });

  const needsProc = hasProc() ? false : 'the job marker is read from /proc';
  test('guard run kills what a job left outside its process group', { skip: needsProc }, () => {
    const job = [
      "const { spawn } = require('node:child_process');",
      "const left = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });",
      'left.unref();',
      "console.log('left ' + left.pid);",
    ].join('\n');
    const run = ckit('guard', 'run', '--label', 'default', '--', process.execPath, '-e', job);
    assert.equal(run.code, 0, run.out + run.err);
    assert.match(run.out, /leftovers killed 1 /);
    assert.equal(isAlive(Number(/^left (\d+)$/m.exec(run.out)?.[1])), false);
  });

  test('guard status reads the memory of this machine and names the floor in use', () => {
    const run = ckit('guard', 'status');
    assert.equal(run.code, 0, run.out + run.err);
    assert.match(run.out, /^memory-guard: RAM \d\S* · available \d/m);
    assert.match(run.out, /^budget: floor 0M · free for jobs \d/m);
  });

  test('guard run refuses a command that does not come after "--"', () => {
    const run = ckit('guard', 'run', '--label', 'default', 'true');
    assert.equal(run.code, 2);
    assert.match(run.err, /unexpected "true"; put the command after "--"/);
  });

  test('reuse lists the uncommitted declaration', () => {
    const run = ckit('reuse', '--files', 'src/a.ts', '--all');
    assert.equal(run.code, 0, run.out + run.err);
    assert.match(run.out, /^parallel-reuse: 1 changed source file\(s\)/m);
    assert.match(run.out, /\+ .*a.* :2/);
    assert.match(ckit('reuse', '--like', 'a').out, /--like a/);
    assert.equal(ckit('reuse', '--like').code, 2);
  });
});
