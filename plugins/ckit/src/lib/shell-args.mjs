// Reading the arguments of a command: which words are options and which name something.

const GNU_TOOLS = new Set(
  `cat cp cut date df du egrep env fgrep find grep head ls mv nice nohup readlink realpath rm rmdir
  sed shred sort stat stdbuf tail tee timeout touch truncate uniq unlink wc xargs`.split(/\s+/),
);

// Homebrew installs the GNU tools with a `g` in front: `gtimeout`, `gsed`, `grm`.
export const plainTool = (program) =>
  program.startsWith('g') && GNU_TOOLS.has(program.slice(1)) ? program.slice(1) : program;

export function positionalWords(args, optionsWithValue) {
  const result = [];
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (!optionsEnded && text === '--') optionsEnded = true;
    else if (!optionsEnded && text.startsWith('-') && text !== '-') {
      if (optionsWithValue.has(text)) i++;
    } else result.push(args[i]);
  }
  return result;
}

export function positionalsOf(args, optionsWithValue) {
  return positionalWords(
    args.map((text) => ({ text })),
    optionsWithValue,
  ).map((word) => word.text);
}

export function dropOptions(words) {
  let i = 0;
  while (i < words.length && words[i].text.startsWith('-')) {
    if (words[i++].text === '--') break;
  }
  return words.slice(i);
}

export function optionValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    for (const name of names) {
      if (text === name) return args[i + 1]?.text ?? null;
      if (text.startsWith(`${name}=`)) return text.slice(name.length + 1);
    }
  }
  return null;
}
