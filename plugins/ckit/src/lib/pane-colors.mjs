// For panes that are looked at from a terminal without 24-bit color: herdr tells every pane
// that it has it, so a marked block in the shell startup file takes COLORTERM away again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsError } from './model-presets.mjs';

export const MODES = ['256', 'truecolor'];
const START = '# >>> ckit herdr pane-colors >>>';
const END = '# <<< ckit herdr pane-colors <<<';
export const LINE = 'if [ "${TERM_PROGRAM:-}" = herdr ]; then unset COLORTERM; fi';
const BLOCK = [
  START,
  '# Programs in herdr panes use 256 colors: the terminal that shows them has no 24-bit color.',
  LINE,
  END,
].join('\n');
const FIND = new RegExp(`(\\r?\\n)?${START}[\\s\\S]*?${END}\\r?\\n?`);

// zsh reads .zshenv for every shell it starts, bash reads .bashrc for the interactive ones a
// pane runs. Another shell has no file here: the caller shows the line to add by hand.
export function shellFile(env = process.env, home = os.homedir()) {
  const shell = path.basename(env.SHELL ?? '');
  if (shell === 'zsh') return path.join(env.ZDOTDIR || home, '.zshenv');
  if (shell === 'bash') return path.join(home, '.bashrc');
  return null;
}

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new SettingsError(`${file}: it cannot be read (${error.code})`);
  }
}

export function paneColors({ env = process.env, home } = {}) {
  const file = shellFile(env, home);
  return { file, mode: file && FIND.test(read(file)) ? '256' : 'truecolor' };
}

// Written in place, not through a rename: a startup file is often a link into a dotfiles folder.
export function setPaneColors(mode, { env = process.env, home } = {}) {
  const file = shellFile(env, home);
  if (!file)
    throw new SettingsError(
      `the shell is ${path.basename(env.SHELL ?? '') || 'unknown'}, and ckit edits the startup file of zsh and bash only. For 256 colors, unset COLORTERM there when TERM_PROGRAM is herdr; in sh that is: ${LINE}`,
    );
  const text = read(file);
  const has = FIND.test(text);
  if (has === (mode === '256')) return { file, changed: false };
  const gap = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  try {
    fs.writeFileSync(file, has ? text.replace(FIND, '') : `${text}${gap}${BLOCK}\n`);
  } catch (error) {
    throw new SettingsError(`${file}: it cannot be written (${error.code ?? error.message})`);
  }
  return { file, changed: true };
}
