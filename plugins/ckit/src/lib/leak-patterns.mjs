// The shapes of text that should not leave the machine with a commit: credentials, which every
// repository keeps out, and personal data, which only a public remote turns into a problem.

const LETTER = /[A-Za-z]/;
const DIGIT = /\d/;
const SYMBOL = /[!@#$%^&*+=~?]/;
// A value that stands for a secret instead of being one: a variable, a template, a lookup.
const REFERENCE =
  /\$\{|\$\(|\{\{|<%|%\(|^\$|^<[^>]*>$|^@[^@]*@$|\b(?:process\.env|os\.environ|getenv|secrets\.|vault:|arn:aws)|\bENV\[/i;
const DUMMY =
  /^(?:(.)\1*|x{3,}\w*|\*+|change[-_]?(?:me|it)\w*|example\w*|sample\w*|dummy\w*|fake\w*|mock\w*|test\w*|todo\w*|placeholder\w*|redacted\w*|your[-_]?\w*|my[-_]?\w*|insert\w*|replace\w*|secret\w*|pass\w*|pwd\w*|token\w*|foo\w*|bar\w*|none|null|nil|undefined|true|false|empty)$/i;
const PATH_LIKE =
  /^(?:\.{0,2}\/|~\/|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/)|\/[^/]*\.[a-z0-9]{2,5}$/i;
const MIN_VARIETY = 5;

// True for a value that reads like a real credential: long enough, mixed, and no stand-in.
export function looksReal(value) {
  if (value.length < 8 || isStandIn(value) || PATH_LIKE.test(value)) return false;
  if (new Set(value).size < MIN_VARIETY) return false;
  return (LETTER.test(value) && DIGIT.test(value)) || SYMBOL.test(value);
}

export const isStandIn = (value) => REFERENCE.test(value) || DUMMY.test(value);

const NAMES =
  'passw(?:or)?d|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|client[_-]?secret|credentials?';
const NAME_HINTS = ['passw', 'pwd', 'secret', 'token', 'key', 'credential'];
// The name has to end with the word: `passwordHint` and `tokenUrl` name something else.
const ASSIGNED = new RegExp(
  `(?:${NAMES})(?![A-Za-z0-9_])["']?\\s*(?:=>|:=|:|=)\\s*(["'\`])([^"'\`\\s]{8,200})\\1`,
  'i',
);
const ASSIGNED_BARE = new RegExp(
  `^\\s*(?:export\\s+|set\\s+|ENV\\s+|ARG\\s+)?[A-Za-z0-9_.-]*(?:${NAMES})\\s*[:=]\\s*([^\\s#'"\`]{8,200})\\s*(?:#.*)?$`,
  'i',
);
// Files that hold settings as `name = value` without quotes.
const SETTINGS_FILE =
  /(?:\.(?:env|properties|ini|conf|cfg|ya?ml|toml|tfvars|envrc)|(?:^|\/)\.env[^/]*|(?:^|\/)Dockerfile[^/]*)$/i;

// `hints`: one of them is in the lower-cased line whenever `test` can match, so most lines cost
// one substring search. `value`: the group that must pass `real`. `files`: only in such files.
export const SECRETS = [
  {
    kind: 'private key',
    hints: ['-----begin'],
    test: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    kind: 'AWS access key',
    hints: ['akia', 'asia'],
    // The key of AWS's own documentation ends in EXAMPLE and opens nothing.
    test: /\b(?:AKIA|ASIA)(?![0-9A-Z]{9}EXAMPLE\b)[0-9A-Z]{16}\b/,
  },
  {
    kind: 'AWS secret key',
    hints: ['secret'],
    test: /aws_?secret_?(?:access_?)?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/i,
  },
  {
    kind: 'GitHub token',
    hints: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
    test: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/,
  },
  {
    kind: 'GitLab token',
    hints: ['glpat-', 'gldt-', 'glrt-', 'glcbt-', 'glptt-', 'glft-', 'glsoat-'],
    test: /\bgl(?:pat|dt|rt|cbt|ptt|ft|soat)-[A-Za-z0-9_-]{20,}/,
  },
  { kind: 'Slack token', hints: ['xox'], test: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/ },
  {
    kind: 'Slack webhook',
    hints: ['hooks.slack.com'],
    test: /hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]{16,}/,
  },
  { kind: 'Google API key', hints: ['aiza'], test: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
  {
    kind: 'Google OAuth client secret',
    hints: ['gocspx-'],
    test: /\bGOCSPX-[A-Za-z0-9_-]{20,}/,
  },
  { kind: 'Anthropic API key', hints: ['sk-ant-'], test: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  {
    kind: 'OpenAI API key',
    hints: ['sk-'],
    test: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9]{48}(?![A-Za-z0-9])/,
  },
  { kind: 'Stripe key', hints: ['k_live_'], test: /\b[rs]k_live_[0-9A-Za-z]{20,}/ },
  { kind: 'npm token', hints: ['npm_'], test: /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/ },
  {
    kind: 'SendGrid key',
    hints: ['sg.'],
    test: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/,
  },
  { kind: 'Hugging Face token', hints: ['hf_'], test: /\bhf_[A-Za-z0-9]{34,}/ },
  { kind: 'PyPI token', hints: ['pypi-'], test: /\bpypi-AgE[A-Za-z0-9_-]{50,}/ },
  {
    kind: 'Azure storage key',
    hints: ['accountkey='],
    test: /AccountKey=[A-Za-z0-9+/]{60,}={0,2}/,
  },
  {
    kind: 'JSON web token',
    hints: ['eyj'],
    test: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
  {
    kind: 'npm registry token',
    hints: ['_authtoken'],
    test: /_authToken\s*=\s*["']?([^\s"']+)/,
    value: 1,
    real: (value) => !isStandIn(value),
  },
  {
    kind: 'password in a URL',
    hints: ['://'],
    test: /\b[a-z][a-z0-9+.-]{1,15}:\/\/([^\s/:@'"`<>]{0,64}):([^\s/@'"`<>]{3,128})@[\w.-]/i,
    value: 2,
    // A password that repeats the user name is the default of a local service.
    real: (value, match) => !isStandIn(value) && value !== match[1],
  },
  {
    kind: 'authorization header',
    hints: ['bearer ', 'basic '],
    test: /\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{16,})/i,
    value: 1,
    real: (value) => !isStandIn(value),
  },
  { kind: 'assigned secret', hints: NAME_HINTS, test: ASSIGNED, value: 2, real: looksReal },
  {
    kind: 'assigned secret',
    hints: NAME_HINTS,
    test: ASSIGNED_BARE,
    value: 1,
    real: looksReal,
    files: SETTINGS_FILE,
  },
];

// Past this length a line is minified or generated: only the shapes with a fixed start are tried.
export const LONG_LINE = 2000;

const SECRET_FILES = [
  [/(?:^|\/)\.env(?:\.(?!(?:example|sample|template|dist|defaults?)$)[\w.-]+)?$/i, 'env file'],
  [/\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i, 'key or certificate store'],
  [/(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$/, 'SSH private key'],
  [/(?:^|\/)\.(?:netrc|git-credentials|pypirc|htpasswd|pgpass)$/, 'credentials file'],
  [/(?:^|\/)(?:credentials|secrets?)\.(?:json|ya?ml|toml|ini)$/i, 'credentials file'],
  [/(?:^|\/)\.aws\/credentials$|(?:^|\/)\.docker\/config\.json$/, 'credentials file'],
  [/\.tfstate(?:\.backup)?$|\.tfvars$/i, 'Terraform state or variables'],
  [/(?:^|\/)kubeconfig$|\.kubeconfig$/i, 'cluster credentials'],
];

// What a file is likely to hold, by its name alone; null for any other file.
export function fileKind(file) {
  return SECRET_FILES.find(([pattern]) => pattern.test(file))?.[1] ?? null;
}

// The kinds of secret one line holds. `lower` is the same line in lower case.
export function secretKinds(line, lower, file = '') {
  const long = line.length > LONG_LINE;
  const kinds = [];
  for (const entry of SECRETS) {
    if ((long && entry.value) || (entry.files && !entry.files.test(file))) continue;
    if (!entry.hints.some((hint) => lower.includes(hint))) continue;
    const match = entry.test.exec(line);
    if (!match || (entry.value && !entry.real(match[entry.value], match))) continue;
    if (!kinds.includes(entry.kind)) kinds.push(entry.kind);
  }
  return kinds;
}

// The bound keeps the search linear: without it a long run of letters before an `@` costs its square.
const EMAIL = /([\w.+-]{1,64})@((?:[\w-]{1,63}\.){1,8}[a-z]{2,24})/gi;
const OPEN_DOMAIN = /^(?:example\.(?:com|org|net)|.*\.(?:example|test|invalid|localhost|local))$/;
const NO_PERSON = /^(?:noreply|no-reply|donotreply|do-not-reply|git|hg|svn)$/;
const FILE_ENDING = /\.(?:png|jpe?g|gif|svg|webp|ico|css|scss|js|ts|json|md|html?|py|rb|go|rs)$/;
// A home directory with the name of its owner. A route that starts with `home` has no third part.
const HOME = new RegExp(
  String.raw`(?<![\w./\\-])(?:[A-Za-z]:)?[/\\](?:home|Users)[/\\]([\w.-]+)[/\\]`,
  'g',
);
const ANYBODY =
  /^(?:user|users|username|you|me|name|runner|ubuntu|node|app|dev|vagrant|ec2-user|admin|root|shared|public|default|test|example)$/i;

function namesSomebody(local, domain) {
  if (NO_PERSON.test(local) || OPEN_DOMAIN.test(domain) || domain.startsWith('users.noreply.'))
    return false;
  // A package with its version and an image with its density are written like an address.
  return !/^\d+\./.test(domain) && !FILE_ENDING.test(domain);
}

// The kinds of personal data one line holds. `login` is this machine's user name, or null.
export function personalKinds(line, lower, { login = null, words = null } = {}) {
  const kinds = [];
  // A minified or generated line is tried for the user's own words only, as it is for secrets.
  const written = line.length <= LONG_LINE;
  if (written && lower.includes('@'))
    for (const [, local, domain] of line.matchAll(EMAIL))
      if (namesSomebody(local.toLowerCase(), domain.toLowerCase())) {
        kinds.push('e-mail address');
        break;
      }
  if (written && (lower.includes('home') || lower.includes('users')))
    for (const [, name] of line.matchAll(HOME))
      if (!ANYBODY.test(name)) {
        kinds.push('home directory path');
        break;
      }
  if (login?.test(line) && !kinds.includes('home directory path'))
    kinds.push('login name of this machine');
  if (words?.test(line)) kinds.push('private word (policy.privateWords)');
  return kinds;
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One pattern for whole words out of `words`; null when none of them is long enough to mean one.
export function wordPattern(words, min = 3) {
  const kept = [...new Set(words.map((word) => String(word).trim()))].filter(
    (word) => word.length >= min,
  );
  if (!kept.length) return null;
  return new RegExp(`(?<![A-Za-z0-9])(?:${kept.map(escaped).join('|')})(?![A-Za-z0-9])`, 'i');
}

// A login name tells nothing when every machine has it.
export const loginPattern = (name) => (name && !ANYBODY.test(name) ? wordPattern([name], 4) : null);
