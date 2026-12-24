// Whose address a commit shows, and whether the place it goes to shows it to everyone. A host
// counts as public when the user listed it; there a commit has to carry a noreply address.

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// `[user@]host:path`, as ssh takes it. One letter before the colon is a Windows drive.
const SCP = /^(?:[^@/\s]+@)?([^:/\s@]{2,}):(?!\/\/)/;

// The host a remote URL names, in lower case; null for a path on this machine.
export function hostOf(url) {
  const text = String(url ?? '').trim();
  if (SCHEME.test(text)) {
    try {
      const { protocol, hostname } = new URL(text);
      return protocol === 'file:' || !hostname ? null : hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      return null;
    }
  }
  if (/^[./~\\]/.test(text)) return null;
  const host = SCP.exec(text)?.[1];
  return host ? host.toLowerCase().replace(/\.$/, '') : null;
}

// The entry of `hosts` that `host` belongs to: the host itself or a subdomain of it.
export function publicHost(host, hosts = []) {
  if (!host) return null;
  return (
    hosts
      .map((entry) => String(entry).toLowerCase().trim())
      .filter(Boolean)
      .find((entry) => host === entry || host.endsWith(`.${entry}`)) ?? null
  );
}

// The first public host among the remotes of a repository, with the remote that names it.
export function publicRemote(remotes, hosts) {
  for (const remote of remotes) {
    const host = publicHost(hostOf(remote.url), hosts);
    if (host) return { host, name: remote.name };
  }
  return null;
}

export const isNoreply = (email, host) =>
  typeof email === 'string' && email.toLowerCase().endsWith(`@users.noreply.${host}`);

// The host's own address for commits made on its web pages.
export const isHostsOwn = (email, host) =>
  typeof email === 'string' && email.toLowerCase() === `noreply@${host}`;

// An address as a reason may show it: the domain tells what is wrong, the name stays out.
export function masked(email) {
  const at = String(email).lastIndexOf('@');
  return at < 0 ? '***' : `***${String(email).slice(at)}`;
}

// The address in `Name <address>`, with or without the time git adds; null without one.
export function emailOf(ident) {
  return /<([^<>]*)>/.exec(String(ident ?? ''))?.[1] ?? null;
}

const lastSet = (env, name) => env.findLast((entry) => String(entry.name).toUpperCase() === name);

// The addresses of the commit to be made. `from`: line (the command sets it), commit (an amended
// or reused commit keeps its author) or config. `unreadable` says why `email` is null.
export function commitIdentity(p, { facts, env = [] }) {
  const has = (flag) => p.flags.has(flag);
  const fromEnv = (name) => {
    const entry = lastSet(env, name);
    if (!entry) return null;
    return entry.dynamic || !entry.value
      ? { from: 'line', email: null, unreadable: `${name} comes from a variable or a command` }
      : { from: 'line', email: entry.value };
  };
  const committer = fromEnv('GIT_COMMITTER_EMAIL') ?? {
    from: 'config',
    email: facts.ident().committer,
  };
  const named = p.values.get('author')?.at(-1);
  if (named) {
    const email = named.dynamic ? null : emailOf(named.text);
    const author = email
      ? { from: 'line', email }
      : { from: 'line', email: null, unreadable: '--author does not show an address' };
    return { author, committer };
  }
  const reused =
    p.values.get('reuse-message')?.at(-1) ?? p.values.get('reedit-message')?.at(-1) ?? null;
  if ((has('amend') || reused) && !has('reset-author')) {
    if (reused?.dynamic)
      return {
        author: {
          from: 'commit',
          email: null,
          unreadable: 'the reused commit is named by a variable',
        },
        committer,
      };
    return { author: { from: 'commit', email: facts.authorOf(reused?.text ?? 'HEAD') }, committer };
  }
  const author = fromEnv('GIT_AUTHOR_EMAIL') ?? { from: 'config', email: facts.ident().author };
  return { author, committer };
}
