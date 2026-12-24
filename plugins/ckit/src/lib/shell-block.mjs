// A marked block in the shell startup file: ckit adds it once, finds it again by its two marker
// lines, and removes exactly that.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsError } from './claude-settings.mjs';

export const shellName = (env = process.env) => path.basename(env.SHELL ?? '') || 'unknown';

// zsh reads .zshenv for every shell it starts, bash reads .bashrc for the interactive ones a
// pane runs. Another shell has no file here: the caller shows the line to add by hand.
export function shellFile(env = process.env, home = os.homedir()) {
  const shell = shellName(env);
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

export function shellBlock(name, lines) {
  const start = `# >>> ckit herdr ${name} >>>`;
  const end = `# <<< ckit herdr ${name} <<<`;
  const block = [start, ...lines, end].join('\n');
  const find = new RegExp(`(\\r?\\n)?${start}[\\s\\S]*?${end}\\r?\\n?`);
  return {
    has: (file) => find.test(read(file)),
    // Written in place, not through a rename: a startup file is often a link into a dotfiles folder.
    set(file, on) {
      const text = read(file);
      const gap = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
      let next = `${text}${gap}${block}\n`;
      // A block that an earlier ckit wrote may hold other lines: it is replaced where it stands.
      if (find.test(text))
        next = text.replace(find, (_, lead = '') => (on ? `${lead}${block}\n` : ''));
      else if (!on) return false;
      if (next === text) return false;
      try {
        fs.writeFileSync(file, next);
      } catch (error) {
        throw new SettingsError(`${file}: it cannot be written (${error.code ?? error.message})`);
      }
      return true;
    },
  };
}
