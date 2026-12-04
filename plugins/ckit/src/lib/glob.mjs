// Minimal glob matching for repo-relative POSIX paths: ** (any depth), * (one segment), ?, {a,b}.
const escape = (text) => text.replace(/[.+^$()|[\]\\]/g, '\\$&');
const cache = new Map();

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) {
        re += '\\{';
        continue;
      }
      re += `(?:${glob
        .slice(i + 1, end)
        .split(',')
        .map(escape)
        .join('|')})`;
      i = end;
    } else re += escape(c);
  }
  return new RegExp(`^${re}$`);
}

export function compile(glob) {
  if (glob instanceof RegExp) return glob;
  if (!cache.has(glob)) cache.set(glob, globToRegExp(glob));
  return cache.get(glob);
}

export const matchesAny = (rel, globs = []) => globs.some((glob) => compile(glob).test(rel));

// Empty `include` means everything; `exclude` always wins.
export function makeMatcher({ include = [], exclude = [] } = {}) {
  return (rel) => (!include.length || matchesAny(rel, include)) && !matchesAny(rel, exclude);
}
