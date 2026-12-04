// ckit config init [--shared] [--project <dir>] [--from angular|next|vite|node] [--force]
//   | show [--project <dir>] | path [--shared] [--project <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configLayers, loadConfig, writeJson } from '../lib/config.mjs';
import { repositoryKey, sharedConfigFile } from '../lib/repository.mjs';
import { canonical, projectConfigFile, ROOT } from '../lib/root.mjs';
import { detectAdapter } from '../verify/adapters/index.mjs';

const EXAMPLES = fileURLToPath(new URL('../../config/examples/', import.meta.url));
const USAGE =
  'usage: ckit config init [--shared] [--project <dir>] [--from angular|next|vite|node] [--force] | show [--project <dir>] | path [--shared] [--project <dir>]\n';

export function run(argv) {
  const [sub, ...rest] = argv;
  const options = { project: ROOT, from: null, force: false, shared: false };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--project') options.project = canonical(rest[++i] ?? ROOT);
    else if (rest[i] === '--from') options.from = rest[++i];
    else if (rest[i] === '--force') options.force = true;
    else if (rest[i] === '--shared') options.shared = true;
  }
  if (sub === 'path') return printPath(options);
  if (sub === 'show') return show(options.project);
  if (sub === 'init') return init(options);
  process.stdout.write(USAGE);
  return sub === '--help' || sub === '-h' ? 0 : 2;
}

// --shared names the file that every clone and worktree of the repository reads.
function targetOf({ project, shared }) {
  if (!shared) return projectConfigFile(project);
  const target = sharedConfigFile(project);
  if (!target)
    process.stderr.write(`ckit config: ${project} is in no git repository; --shared needs one\n`);
  return target;
}

function printPath(options) {
  const target = targetOf(options);
  if (!target) return 1;
  process.stdout.write(`${target}\n`);
  return 0;
}

// The example for the detected adapter becomes the project's config, outside the repository.
function init(options) {
  const { project, from, force, shared } = options;
  const adapter = from ?? detectAdapter(project).name;
  const example = path.join(EXAMPLES, `${adapter}.json`);
  if (!fs.existsSync(example)) {
    process.stderr.write(`ckit config: no example for adapter "${adapter}"\n`);
    return 2;
  }
  const target = targetOf(options);
  if (!target) return 1;
  if (fs.existsSync(target) && !force) {
    process.stderr.write(`ckit config: ${target} exists (use --force to overwrite)\n`);
    return 1;
  }
  const config = JSON.parse(fs.readFileSync(example, 'utf8'));
  if (shared) config.$repository = repositoryKey(project);
  else config.$project = project;
  writeJson(target, config);
  const owner = shared ? `every checkout of ${config.$repository}` : project;
  process.stdout.write(`ckit config: wrote ${target} (adapter ${adapter}) for ${owner}\n`);
  // A file for this path is read after the shared one, so it would hide what was just written.
  const own = projectConfigFile(project);
  if (shared && fs.existsSync(own))
    process.stdout.write(`ckit config: ${own} also exists and overrides it for ${project}\n`);
  return 0;
}

function show(project) {
  const layers = configLayers({ root: project });
  for (const layer of layers) {
    const state = layer.error ? `error: ${layer.error}` : layer.value ? 'loaded' : 'absent';
    process.stdout.write(`${state.padEnd(7)} ${layer.file}\n`);
  }
  process.stdout.write(`${JSON.stringify(loadConfig({ root: project }), null, 2)}\n`);
  return 0;
}
