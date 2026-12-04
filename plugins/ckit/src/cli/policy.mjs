// ckit policy '<command>' [--cwd <dir>] [--git readonly|working-branches|allow] [--requested]
//   [--installs ask|allow] [--mode <permission-mode>]: prints the session guard's verdict.
import { GIT_MODES } from '../lib/config.mjs';
import { judgeShell } from '../lib/install-gate.mjs';
import { ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import { aliasLookup } from '../lib/shell-aliases.mjs';

const USAGE =
  "usage: ckit policy '<command>' [--cwd <dir>] [--git readonly|working-branches|allow] [--requested] [--installs ask|allow] [--mode <permission-mode>]\n";
const OPTIONS = { '--cwd': 'cwd', '--git': 'git', '--installs': 'installs', '--mode': 'mode' };

export async function run(argv) {
  const options = { cwd: ROOT, aliases: aliasLookup() };
  // Stands in for the user's message: under "working-branches" a git write that nobody asked
  // for needs a yes, and `--requested` judges the command as in a turn that asked for git.
  const request = { requested: false, known: true, words: [] };
  const commands = [];
  for (let i = 0; i < argv.length; i++) {
    if (Object.hasOwn(OPTIONS, argv[i])) options[OPTIONS[argv[i]]] = argv[++i];
    else if (argv[i] === '--requested') request.requested = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      process.stdout.write(USAGE);
      return 0;
    } else commands.push(argv[i]);
  }
  if (!commands.length) {
    process.stderr.write('ckit policy: give a shell command to evaluate\n');
    return 2;
  }
  if (options.git !== undefined) {
    // A mode nobody defined would be read as "readonly" and answer a question nobody asked.
    if (!GIT_MODES.includes(options.git)) {
      process.stderr.write(`ckit policy: --git takes ${GIT_MODES.join(', ')}\n`);
      return 2;
    }
    // `--git` stands for CLAUDE_KIT_GIT_POLICY: the config of the repository a command writes
    // to is read with it as well, as in a session started with that variable.
    process.env.CLAUDE_KIT_GIT_POLICY = options.git;
    delete options.git;
  }
  const who = { sessionId: sessionIdFromEnv(), request };
  let worst = 0;
  for (const command of commands) {
    const result = await judgeShell(command, options, who);
    const verdict = result.decision ?? 'allow';
    worst = Math.max(worst, verdict === 'deny' ? 2 : verdict === 'ask' ? 1 : 0);
    const writes = result.writes.length ? ` writes: ${result.writes.join(', ')}` : '';
    process.stdout.write(`${verdict.padEnd(5)} ${command}${writes}\n`);
    for (const line of result.reason ? result.reason.split('\n') : [])
      process.stdout.write(`      ${line}\n`);
  }
  return worst;
}
