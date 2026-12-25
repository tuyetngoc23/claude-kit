// For panes that are looked at from a terminal without 24-bit color: herdr tells every pane
// that it has it, so a marked block in the shell startup file takes COLORTERM away again.
import { SettingsError } from './claude-settings.mjs';
import { shellBlock, shellFile, shellName } from './shell-block.mjs';

export const MODES = ['256', 'truecolor'];
export const LINE = 'if [ "${TERM_PROGRAM:-}" = herdr ]; then unset COLORTERM; fi';
const BLOCK = shellBlock('pane-colors', [
  '# Programs in herdr panes use 256 colors: the terminal that shows them has no 24-bit color.',
  LINE,
]);

export function paneColors({ env = process.env, home } = {}) {
  const file = shellFile(env, home);
  return { file, mode: file && BLOCK.has(file) ? '256' : 'truecolor' };
}

export function setPaneColors(mode, { env = process.env, home } = {}) {
  const file = shellFile(env, home);
  if (!file)
    throw new SettingsError(
      `the shell is ${shellName(env)}, and ckit edits the startup file of zsh and bash only. For 256 colors, unset COLORTERM there when TERM_PROGRAM is herdr; in sh that is: ${LINE}`,
    );
  return { file, changed: BLOCK.set(file, mode === '256') };
}
