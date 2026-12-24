// ckit leaks [--staged | --outgoing [<remote>] | --all] [--json]: the lines that look like
// secrets or private data, as the git guard finds them; exit 1 when there are any.
import { describe } from '../lib/leaks.mjs';
import { scanRepository } from '../lib/leak-scan.mjs';
import { ROOT } from '../lib/root.mjs';

const USAGE = `usage: ckit leaks [--staged | --outgoing [<remote>] | --all] [--json]

Lists added lines that look like secrets (keys, tokens, passwords, files such as .env) and,
where the repository goes to a public host (policy.publicHosts), like personal data: e-mail
addresses, home directory paths, the login name of this machine, policy.privateWords.
It prints where a line is and what it looks like, never the line itself.
  (no option)            every uncommitted change, staged or not, and every new file
  --staged               what the next commit would add
  --outgoing [<remote>]  the commits a push would bring to the remote for the first time
  --all                  every tracked file as it is now
  --json                 the list as JSON
Exit status: 0 nothing found, 1 something found, 2 the check could not run or read all of it.
`;
const SCOPE_FLAGS = { '--staged': 'staged', '--outgoing': 'outgoing', '--all': 'all' };

function parse(argv) {
  const call = { scope: 'changes', remote: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === '-h' || word === '--help') return { help: true };
    if (word === '--json') call.json = true;
    else if (Object.hasOwn(SCOPE_FLAGS, word)) {
      if (call.scope !== 'changes') return { unknown: `${word} (one scope at a time)` };
      call.scope = SCOPE_FLAGS[word];
      const next = argv[i + 1];
      if (word === '--outgoing' && next && !next.startsWith('-')) call.remote = argv[++i];
    } else return { unknown: word };
  }
  return call;
}

export function run(argv) {
  const call = parse(argv);
  if (call.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (call.unknown) {
    process.stderr.write(`ckit leaks: unknown option ${call.unknown}\n${USAGE}`);
    return 2;
  }
  const result = scanRepository(ROOT, call.scope, { remote: call.remote });
  if (result.error) {
    process.stderr.write(`ckit leaks: ${result.error}\n`);
    return 2;
  }
  const { findings, truncated } = result;
  if (call.json) {
    process.stdout.write(`${JSON.stringify({ scope: call.scope, ...result }, null, 2)}\n`);
    return findings.length ? 1 : truncated ? 2 : 0;
  }
  const looked = result.personal
    ? `secrets and personal data: this goes to ${result.host}`
    : 'secrets only: no remote on a public host';
  const lines = findings.length
    ? [
        `ckit leaks: ${findings.length} finding(s) in ${result.what} (${looked})`,
        ...describe(findings, { max: Infinity }),
      ]
    : [`ckit leaks: nothing found in ${result.what} (${looked})`];
  if (truncated)
    lines.push(
      'Not all of it could be read (a large or binary file, more commits than ckit reads, or git gave no answer): look at the rest yourself.',
    );
  process.stdout.write(`${lines.join('\n')}\n`);
  return findings.length ? 1 : truncated ? 2 : 0;
}
