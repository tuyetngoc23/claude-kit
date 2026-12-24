// What a commit message says before git takes it: its text as far as the command line shows
// it, the lines that credit an AI agent, and the form a repository asks of its subject.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_FILE = 64 * 1024;
const SHOWN = 3;
export const TYPES = [
  'feat',
  'fix',
  'chore',
  'docs',
  'refactor',
  'test',
  'perf',
  'style',
  'build',
  'ci',
  'revert',
];
// Subjects git or a tool writes by itself; commitlint leaves the same ones alone.
const GENERATED = /^(?:Merge |Revert "|Reapply "|(?:fixup|squash|amend)! )/;
// The form Claude Code writes a message in: `-m "$(cat <<'EOF' … EOF)"`.
const HEREDOC = /^\$\(\s*cat\s*<<(-?)\s*(?:'([\w-]+)'|"([\w-]+)"|([\w-]+))[ \t]*\n([\s\S]*)\)$/;
const EXPANDS = /[$`\\]/;

// The text between the heredoc's first line and its end word, or null when the shell would
// still change it or when the form is another one.
function heredocBody(text) {
  const match = HEREDOC.exec(text);
  if (!match) return null;
  const [, dash, single, double, bare, rest] = match;
  const word = single ?? double ?? bare;
  const rows = rest.split('\n');
  const end = rows.findIndex((row) => (dash ? row.replace(/^\t+/, '') : row) === word);
  if (
    end < 0 ||
    rows
      .slice(end + 1)
      .join('')
      .trim()
  )
    return null;
  const body = rows.slice(0, end).map((row) => (dash ? row.replace(/^\t+/, '') : row));
  if (bare && body.some((row) => EXPANDS.test(row))) return null;
  return body.join('\n');
}

function wordText(word) {
  if (!word.dynamic) return word.text;
  return heredocBody(word.text);
}

// `given`: the command brings text; `worded`: the message itself, not only trailers. `known`:
// ckit can read all of it, else `why` says what not. `text` is the message with its trailers.
export function readMessage(p, { dir = process.cwd(), files = fs } = {}) {
  const messages = p.values.get('message') ?? [];
  const fromFile = p.values.get('file')?.at(-1) ?? null;
  const trailers = p.values.get('trailer') ?? [];
  const worded = messages.length > 0 || Boolean(fromFile);
  if (!worded && !trailers.length) return { given: false, worded, known: true, text: '' };
  const unknown = (why) => ({ given: true, worded, known: false, text: '', why });
  const parts = [];
  for (const word of messages) {
    const text = wordText(word);
    if (text === null) return unknown('it comes from a variable or a command');
    parts.push(text);
  }
  if (fromFile) {
    if (fromFile.dynamic) return unknown('its file is named by a variable or a command');
    if (fromFile.text === '-') return unknown('it comes from standard input');
    const content = readSmall(files, path.resolve(dir, fromFile.text));
    if (content === null) return unknown(`the file ${fromFile.text} cannot be read yet`);
    parts.push(content);
  }
  for (const word of trailers) {
    if (word.dynamic) return unknown('a trailer comes from a variable or a command');
    // git takes `key=value` for a trailer as well as `key: value`.
    parts.push(word.text.replace(/^([\w-]+)\s*=\s*/, '$1: '));
  }
  return { given: true, worded, known: true, text: parts.join('\n\n') };
}

function readSmall(files, file) {
  try {
    if (files.statSync(file).size > MAX_FILE) return null;
    return files.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

const KEY =
  /^\s*(?:co-authored-by|co-developed-by|generated-by|assisted-by|authored-by|signed-off-by)\s*:(.*)$/i;
// "Claude" is also a first name: a trailer names the agent only with a model, alone or by address.
const AGENT_IN_TRAILER = [
  /\banthropic\b/i,
  /\bclaude\s+(?:code|opus|sonnet|haiku|fable|mythos|instant|ai|\d)/i,
  /^\s*claude\s*(?:<|$)/i,
  /@claude\.(?:ai|com)\b/i,
  /\b(?:chatgpt|openai|copilot|codex|aider|windsurf|codeium|antigravity|tabnine|cline)\b/i,
  /\bdevin[\s-]?ai\b/i,
  /\bcursor\s?agent\b|@cursor\.(?:com|sh)\b/i,
  /\bgemini[\s-](?:cli|code|pro|flash|ultra|\d)|google-labs-jules|gemini-code-assist/i,
];
const MADE_WITH =
  /^[^\p{L}\p{N}]*(?:generated|created|written|authored|built|made)\s+(?:with|by|using)\s+\[?(?:claude|chatgpt|openai|copilot|codex|gemini|cursor|aider|windsurf|antigravity|devin|cline)\b/iu;
const SESSION = /^\s*claude-session\s*:|claude\.ai\/code\/session/i;

// Whether a name or an address, as a trailer or an author gives it, is that of an AI agent.
export const namesAgent = (value) => AGENT_IN_TRAILER.some((agent) => agent.test(value));

// The lines of a message that credit an AI agent or name its session, at most three of them.
export function agentLines(text) {
  const lines = [];
  for (const row of text.split('\n')) {
    const value = KEY.exec(row)?.[1];
    const credits = value !== undefined && namesAgent(value);
    if (credits || MADE_WITH.test(row) || SESSION.test(row)) lines.push(row.trim());
  }
  return lines.slice(0, SHOWN);
}

const RULE_FILES = [
  ...['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map((ending) => `commitlint.config.${ending}`),
  '.commitlintrc',
  ...['json', 'yaml', 'yml', 'js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map(
    (ending) => `.commitlintrc.${ending}`,
  ),
  '.czrc',
  '.cz.json',
  '.cz.toml',
  '.cz.yaml',
  'cz.json',
  'cz.toml',
  'cz.yaml',
  '.gitlint',
  '.husky/commit-msg',
];
// Hook managers keep every hook in one file: the hook counts only when the file names it.
const HOOK_LISTS = [
  'lefthook.yml',
  'lefthook.yaml',
  '.lefthook.yml',
  '.lefthook.yaml',
  'lefthook.json',
  'lefthook.toml',
  '.pre-commit-config.yaml',
];

const present = (files, file) => {
  try {
    return files.statSync(file).isFile();
  } catch {
    return false;
  }
};
// A directory as a reason names it: from the repository, or from the home directory as `~`.
function shown(top, dir, home) {
  const rel = path.relative(top, dir);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel || '.';
  const fromHome = path.relative(home, dir);
  return fromHome.startsWith('..') || path.isAbsolute(fromHome) ? dir : path.join('~', fromHome);
}

// The file in which a repository states its own rule for commit messages, or null. `hooksPath`
// and `template` are git's core.hooksPath and commit.template; `gitDirs` hold the hooks.
export function repoRule(
  top,
  { files = fs, hooksPath = null, template = null, gitDirs = [], home = os.homedir() } = {},
) {
  if (!top) return null;
  const found = RULE_FILES.find((name) => present(files, path.join(top, name)));
  if (found) return { source: found };
  const manifest = readSmall(files, path.join(top, 'package.json'));
  if (manifest && /"commitlint"\s*:|"commitizen"\s*:/.test(manifest))
    return { source: 'package.json' };
  const listed = HOOK_LISTS.find((name) =>
    /commit-msg/.test(readSmall(files, path.join(top, name)) ?? ''),
  );
  if (listed) return { source: listed };
  // With core.hooksPath set git runs the hooks of that directory alone.
  const hookDirs = hooksPath
    ? [path.resolve(top, hooksPath.replace(/^~(?=\/|$)/, home))]
    : gitDirs.map((dir) => path.join(dir, 'hooks'));
  for (const dir of hookDirs) {
    // husky keeps a stub for every hook beside its runner `h`: the hook itself is one level up.
    const real = present(files, path.join(dir, 'h')) ? path.dirname(dir) : dir;
    if (present(files, path.join(real, 'commit-msg')))
      return { source: `the commit-msg hook in ${shown(top, real, home)}` };
  }
  if (template) return { source: `commit.template (${template})` };
  return present(files, path.join(top, '.gitmessage')) ? { source: '.gitmessage' } : null;
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const conventional = (types) =>
  new RegExp(`^(?:${types.map(escaped).join('|')})(?:\\([^()\\s][^()]*\\))?!?: \\S`);

// The rule for one repository. `setting` is policy.commitMessage; `own` what repoRule() found.
// `kind`: off, own (the repository checks it itself), types or pattern.
export function messageRule(setting, own = null) {
  if (setting === 'off') return { kind: 'off' };
  if (setting !== null && typeof setting === 'object' && !Array.isArray(setting)) {
    const example = typeof setting.example === 'string' ? setting.example : null;
    if (typeof setting.pattern === 'string' && setting.pattern) {
      try {
        return {
          kind: 'pattern',
          test: new RegExp(setting.pattern),
          text: setting.pattern,
          example,
        };
      } catch {
        return { ...messageRule('conventional'), broken: setting.pattern };
      }
    }
    const types = Array.isArray(setting.types)
      ? setting.types.filter((type) => typeof type === 'string' && type)
      : [];
    if (types.length) return { kind: 'types', types, test: conventional(types), example };
    return messageRule('conventional');
  }
  if (setting !== 'conventional' && own) return { kind: 'own', source: own.source };
  return { kind: 'types', types: TYPES, test: conventional(TYPES), example: null };
}

export const subjectOf = (text) =>
  text
    .split('\n')
    .map((row) => row.trim())
    .find(Boolean) ?? '';

// How a subject has to look under a rule, in words for Claude and for the user.
export function describeRule(rule) {
  if (rule.kind === 'own') return `the rule in ${rule.source}`;
  if (rule.kind === 'pattern')
    return `the pattern ${rule.text}${rule.example ? `, as in "${rule.example}"` : ''}`;
  if (rule.kind !== 'types') return 'no rule';
  const example = rule.example ?? `${rule.types[0]}(scope): what changed`;
  return `\`type(scope): subject\` with the type one of ${rule.types.join(', ')}, as in "${example}"; the scope is optional`;
}

// Null when the subject fits the rule, or when the rule is not ckit's to check; else the subject.
export function subjectProblem(text, rule) {
  if (rule.kind !== 'types' && rule.kind !== 'pattern') return null;
  const subject = subjectOf(text);
  if (GENERATED.test(subject) || rule.test.test(subject)) return null;
  return { subject };
}
