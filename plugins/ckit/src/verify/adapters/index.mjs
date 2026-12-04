import { packageJson } from '../../lib/root.mjs';
import { angular } from './angular.mjs';
import { next } from './next.mjs';
import { node } from './node.mjs';
import { vite } from './vite.mjs';

export const ADAPTERS = { angular, next, vite, node };
// next sits before vite: a Next.js app depends on react too.
const ORDER = [angular, next, vite, node];

// The adapter is chosen per package from its dependencies unless the config names one.
export function detectAdapter(dir, { adapter = 'auto' } = {}) {
  if (adapter !== 'auto' && ADAPTERS[adapter]) return ADAPTERS[adapter];
  const pkg = packageJson(dir);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  return ORDER.find((candidate) => candidate.detect(deps, dir)) ?? node;
}
