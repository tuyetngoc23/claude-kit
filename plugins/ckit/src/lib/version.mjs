// The version Claude Code installs and updates by. plugin.json is the source; package.json, the
// lockfile and the marketplace metadata mirror it (scripts/release.mjs writes them together).
import fs from 'node:fs';

export function pluginVersion() {
  try {
    const manifest = new URL('../../.claude-plugin/plugin.json', import.meta.url);
    return JSON.parse(fs.readFileSync(manifest, 'utf8')).version ?? '?';
  } catch {
    return '?';
  }
}

const PART = '(0|[1-9]\\d*)';
export const isVersion = (text) => new RegExp(`^${PART}\\.${PART}\\.${PART}$`).test(String(text));

// Anything that is not x.y.z sorts lowest, so a damaged stamp never looks newer than this copy.
export function compareVersions(a, b) {
  const parts = (version) => (isVersion(version) ? String(version).split('.').map(Number) : []);
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? -1) - (right[i] ?? -1);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}
