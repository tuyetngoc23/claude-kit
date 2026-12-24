// The settings.json of a Claude config directory: where it is, what it holds, and how a changed
// copy is written out. The same error is used for every settings file ckit reads or rewrites.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPlainObject } from './config.mjs';
import { canonical } from './root.mjs';

export class SettingsError extends Error {}

export const defaultConfigDir = (env = process.env) =>
  env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// The real file, so directories that share one settings.json through a link name the same one.
// A directory that is not there is refused, not created: it is most likely a mistyped path.
export function settingsFile(dir) {
  const real = canonical(dir || '.');
  if (!dir || !isDirectory(real)) throw new SettingsError(`${dir || '(empty)'}: no such directory`);
  const file = path.join(real, 'settings.json');
  return fs.existsSync(file) ? canonical(file) : file;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new SettingsError(`${file}: it cannot be read (${error.code})`);
  }
}

// A file that is no plain JSON object is refused, as install.sh does: written back, it would
// lose what the user had there. A file that is missing or empty holds no setting.
export function readSettings(file) {
  const text = readText(file);
  let data = {};
  try {
    if (text.trim()) data = JSON.parse(text);
  } catch (error) {
    throw new SettingsError(`${file}: it is not valid JSON (${error.message})`);
  }
  if (!isPlainObject(data)) throw new SettingsError(`${file}: it is not a JSON object`);
  return { text, data };
}

// Keeps the file's own indentation and final newline, so a diff shows the changed keys and no more.
export function serialize(data, text) {
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
  return `${JSON.stringify(data, null, indent)}${text && !text.endsWith('\n') ? '' : '\n'}`;
}
