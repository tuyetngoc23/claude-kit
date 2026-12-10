// What the reports of `ckit timing` and `ckit usage` share: an error the command reports itself,
// a date option, the sessions of this directory and the pieces of a row.
import { canonical, isUnderRoot, SESSION_ROOT } from '../lib/root.mjs';

const LABEL = 13;

// Code 2 is a wrong command line: the command prints its usage text after the message.
export class Stop extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// A bare date is local midnight, so `--since` and `--until` of one date split the sessions.
export function dateOf(text, flag) {
  if (text === null) return null;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const at = day ? new Date(+day[1], +day[2] - 1, +day[3]).getTime() : Date.parse(text);
  if (!Number.isFinite(at)) throw new Stop(`${flag} needs a date such as 2026-11-25`, 2);
  return at;
}

// Whether a session that began in `cwd` belongs to the directory this session started in; each
// place is resolved once. A shell that follows another checkout still reports on its own sessions.
export function sessionsHere(root = SESSION_ROOT) {
  const places = new Map();
  return (cwd) => {
    if (!places.has(cwd)) {
      const real = canonical(cwd);
      places.set(cwd, real === root || isUnderRoot(real, root));
    }
    return places.get(cwd);
  };
}

export const share = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%');
export const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;
export const row = (label, text) => `${label.padEnd(LABEL)}${text}`;
export const join = (parts) => parts.filter(Boolean).join(' · ');
export const short = (model) => String(model ?? 'unknown model').replace(/^claude-/, '');
