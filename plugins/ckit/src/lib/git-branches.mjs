// Which branches Claude may not write to: a built-in list, what the repository itself marks as its
// main line, and the entries of policy.protectedBranches.

export const BUILT_IN_PROTECTED = [
  'main',
  'master',
  'develop',
  'dev',
  'staging',
  'production',
  'release/*',
  'deploy/*',
];

const matchers = new Map();

// `refs/heads/x` and `x` name one branch.
export const shortBranch = (ref) => String(ref ?? '').replace(/^refs\/heads\//, '');

// Entries add to the built-in names; one that starts with `!` takes a name off the list, also a
// built-in one or the remote's default branch. Entries are read in order, so a later one wins.
export function protectedBranches({
  remoteDefaults = [],
  integrationBranch = null,
  entries = [],
} = {}) {
  const patterns = new Map();
  const add = (entry) => {
    const name = typeof entry === 'string' ? shortBranch(entry.trim()) : '';
    if (name && !patterns.has(key(name))) patterns.set(key(name), name);
  };
  [...BUILT_IN_PROTECTED, ...remoteDefaults, integrationBranch].forEach(add);
  for (const entry of Array.isArray(entries) ? entries : []) {
    const text = typeof entry === 'string' ? entry.trim() : '';
    if (text.startsWith('!')) patterns.delete(key(text.slice(1)));
    else add(text);
  }
  return [...patterns.values()];
}

// `*` stands for any characters, a slash included; upper and lower case are one name.
export function isProtected(branch, patterns) {
  const name = shortBranch(branch);
  return Boolean(name) && patterns.some((pattern) => matcher(pattern).test(name));
}

export const describeProtected = (patterns) => patterns.join(', ');

const key = (name) => shortBranch(name.trim()).toLowerCase();

function matcher(pattern) {
  if (!matchers.has(pattern)) {
    const source = pattern
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    matchers.set(pattern, new RegExp(`^${source}$`, 'i'));
  }
  return matchers.get(pattern);
}
