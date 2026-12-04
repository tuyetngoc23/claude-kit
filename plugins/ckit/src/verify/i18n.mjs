import fs from 'node:fs';
import path from 'node:path';
import { firstLine } from '../lib/project.mjs';
import { ROOT } from '../lib/root.mjs';

// Templates name translation files with {lang} and an optional {ns}: keys this session added to
// one language must exist in every other language of the same namespace.
export function checkI18n(entries, { files = [], languages = [], root = ROOT } = {}) {
  const templates = files.map(compile).filter(Boolean);
  const issues = [];
  const seen = new Set();
  for (const entry of entries) {
    const hit = templates.map((template) => match(template, entry.rel)).find(Boolean);
    if (!hit || entry.current === null) continue;
    const current = parse(entry.current);
    if (current instanceof Error) {
      issues.push(`${entry.rel}: invalid JSON (${firstLine(current.message)})`);
      continue;
    }
    const base = entry.base ? parse(entry.base) : {};
    const before = leafKeys(base instanceof Error ? {} : base);
    const added = [...leafKeys(current)].filter((key) => !before.has(key));
    if (!added.length) continue;
    const langs = (
      languages.length ? languages : discoverLanguages(hit.template, hit.ns, root)
    ).filter((lang) => lang !== hit.lang);
    for (const lang of langs) {
      const other = render(hit.template, { lang, ns: hit.ns });
      seen.add(lang);
      const counterpart = parse(readOrEmpty(path.join(root, other)));
      if (counterpart instanceof Error) {
        issues.push(`${other}: invalid JSON (${firstLine(counterpart.message)})`);
        continue;
      }
      const available = leafKeys(counterpart);
      const missing = added.filter((key) => !available.has(key));
      if (!missing.length) continue;
      const shown =
        missing.length > 4 ? `${missing.slice(0, 4).join(', ')}, ...` : missing.join(', ');
      issues.push(`${other} lacks ${missing.length} key(s) added to ${entry.rel}: ${shown}`);
    }
  }
  return { issues, languages: [...seen].sort() };
}

export function compile(template) {
  if (typeof template !== 'string' || !template.includes('{lang}')) return null;
  const source = template
    .replace(/[.+^$()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*/g, '[^/]*')
    .replace('{lang}', '(?<lang>[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)')
    .replace('{ns}', '(?<ns>[^/]+?)');
  return { template, regex: new RegExp(`^${source}$`) };
}

function match({ template, regex }, rel) {
  const found = regex.exec(rel);
  return found ? { template, lang: found.groups.lang, ns: found.groups.ns ?? null } : null;
}

function render(template, { lang, ns }) {
  return template.replace('{lang}', lang).replace('{ns}', ns ?? '');
}

// Reads the languages that exist on disk next to the changed file, so nothing needs configuring.
function discoverLanguages(template, ns, root) {
  const segments = template.split('/');
  const index = segments.findIndex((segment) => segment.includes('{lang}'));
  if (index < 0) return [];
  const dir = path.join(root, ...segments.slice(0, index).map((s) => s.replace('{ns}', ns ?? '')));
  const probe = compile(segments[index].replace('{ns}', ns ?? ''));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found = new Set();
  for (const name of names) {
    const hit = probe && probe.regex.exec(name);
    if (!hit) continue;
    const rest = segments.slice(index + 1).map((s) => s.replace('{ns}', ns ?? ''));
    if (!rest.length || fs.existsSync(path.join(dir, name, ...rest))) found.add(hit.groups.lang);
  }
  return [...found].sort();
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    return error;
  }
}

function readOrEmpty(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '{}';
  }
}

function leafKeys(value, prefix = '', keys = new Set()) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value))
      leafKeys(child, prefix ? `${prefix}.${key}` : key, keys);
  } else if (prefix) keys.add(prefix);
  return keys;
}
