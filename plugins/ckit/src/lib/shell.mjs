// Quote-aware shell tokenizer: flattens a command line into simple commands, including the ones
// nested in $(...), backticks, <(...) and expanding heredocs. Not a full shell grammar.

export class ShellParseError extends Error {}

const MAX_DEPTH = 8;
const TWO_CHAR_OPERATORS = ['&&', '||', '|&', ';;', ';&'];
const REDIRECT = /^(&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/;
const ANSI_ESCAPES = { n: '\n', t: '\t', '\\': '\\', "'": "'", '"': '"' };

export function parseShell(source, { dialect = 'bash', depth = 0 } = {}) {
  if (depth > MAX_DEPTH) throw new ShellParseError('nesting too deep');
  const commands = [];
  new Parser(source, dialect, depth, commands).run();
  return commands;
}

class Parser {
  constructor(source, dialect, depth, commands) {
    this.s = source;
    this.i = 0;
    this.dialect = dialect;
    this.depth = depth;
    this.commands = commands;
    this.escapeChar = dialect === 'powershell' ? '`' : '\\';
    this.cmd = newCommand();
    this.word = null;
    this.redirect = null;
    this.heredocs = [];
  }

  run() {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === this.escapeChar) this.escaped();
      else if (c === "'") this.singleQuoted();
      else if (c === '"') this.doubleQuoted();
      else if (c === '$') this.dollar();
      else if (c === '`') this.backtick();
      else if (c === ' ' || c === '\t' || c === '\r') {
        this.endWord();
        this.i++;
      } else if (c === '#' && !this.word) this.skipComment();
      else if ((c === '<' || c === '>') && s[this.i + 1] === '(' && this.dialect === 'bash') {
        this.processSubstitution();
      } else if (!this.redirectOperator() && !this.controlOperator()) {
        this.appendText(c);
        this.i++;
      }
    }
    this.endWord();
    this.endCommand();
  }

  escaped() {
    const next = this.s[this.i + 1];
    if (next === undefined) this.i++;
    else if (next === '\n') this.i += 2;
    else {
      this.ensureWord(true).text += next;
      this.i += 2;
    }
  }

  singleQuoted() {
    const end = this.s.indexOf("'", this.i + 1);
    if (end < 0) throw new ShellParseError('unterminated single quote');
    this.ensureWord(true).text += this.s.slice(this.i + 1, end);
    this.i = end + 1;
  }

  doubleQuoted() {
    const s = this.s;
    const word = this.ensureWord(true);
    this.i++;
    while (this.i < s.length && s[this.i] !== '"') {
      const c = s[this.i];
      if (c === this.escapeChar && this.i + 1 < s.length) {
        const next = s[this.i + 1];
        const special = this.dialect !== 'bash' || '$`"\\\n'.includes(next);
        if (!special) word.text += c;
        if (next !== '\n') word.text += next;
        this.i += 2;
      } else if (c === '$') this.dollar(true);
      else if (c === '`' && this.dialect === 'bash') this.backtick();
      else {
        word.text += c;
        this.i++;
      }
    }
    if (this.i >= s.length) throw new ShellParseError('unterminated double quote');
    this.i++;
  }

  dollar(inDoubleQuotes = false) {
    const s = this.s;
    const next = s[this.i + 1];
    if (next === '(') {
      const end = findClosing(s, this.i + 1);
      if (s[this.i + 2] !== '(') this.nested(s.slice(this.i + 2, end));
      this.appendDynamic(s.slice(this.i, end + 1));
      this.i = end + 1;
    } else if (next === '{') {
      const end = s.indexOf('}', this.i + 2);
      if (end < 0) throw new ShellParseError('unterminated ${');
      this.appendDynamic(s.slice(this.i, end + 1));
      this.i = end + 1;
    } else if (next === "'" && this.dialect === 'bash' && !inDoubleQuotes) {
      this.ansiQuoted();
    } else {
      const match = /^\$([A-Za-z_][\w:]*|[0-9@*#?$!-])/.exec(s.slice(this.i));
      if (match) {
        this.appendDynamic(match[0]);
        this.i += match[0].length;
      } else {
        this.appendText('$');
        this.i++;
      }
    }
  }

  ansiQuoted() {
    const s = this.s;
    const word = this.ensureWord(true);
    let j = this.i + 2;
    while (j < s.length && s[j] !== "'") {
      if (s[j] === '\\' && j + 1 < s.length) {
        const known = ANSI_ESCAPES[s[j + 1]];
        // \x41, \u…, octal and the like stand for a character that is not worked out here.
        if (known === undefined) word.dynamic = true;
        word.text += known ?? s[j + 1];
        j += 2;
      } else word.text += s[j++];
    }
    if (j >= s.length) throw new ShellParseError("unterminated $'");
    this.i = j + 1;
  }

  backtick() {
    const s = this.s;
    let j = this.i + 1;
    let inner = '';
    while (j < s.length && s[j] !== '`') {
      if (s[j] === '\\' && j + 1 < s.length) {
        inner += s[j + 1];
        j += 2;
      } else inner += s[j++];
    }
    if (j >= s.length) throw new ShellParseError('unterminated backtick');
    this.nested(inner);
    this.appendDynamic(s.slice(this.i, j + 1));
    this.i = j + 1;
  }

  processSubstitution() {
    const end = findClosing(this.s, this.i + 1);
    this.nested(this.s.slice(this.i + 2, end));
    this.appendDynamic(this.s.slice(this.i, end + 1));
    this.i = end + 1;
  }

  skipComment() {
    const newline = this.s.indexOf('\n', this.i);
    this.i = newline < 0 ? this.s.length : newline;
  }

  redirectOperator() {
    const match = REDIRECT.exec(this.s.slice(this.i, this.i + 4));
    if (!match || (this.dialect === 'powershell' && match[1].startsWith('<'))) return false;
    const fd = this.word && !this.word.quoted && !this.word.dynamic && /^\d+$/.test(this.word.text);
    if (fd) this.word = null;
    else this.endWord();
    this.redirect = match[1];
    this.i += match[1].length;
    return true;
  }

  controlOperator() {
    const two = this.s.slice(this.i, this.i + 2);
    const op = TWO_CHAR_OPERATORS.includes(two)
      ? two
      : '&|;()\n'.includes(this.s[this.i])
        ? this.s[this.i]
        : null;
    if (!op) return false;
    this.i += op.length;
    this.endWord();
    // Lets a caller see that this command's output feeds the next one (`curl … | sh`).
    if (op === '|' || op === '|&') this.cmd.pipe = true;
    // What follows a command tells `cd x && git …` from `cd x; git …`, where git may run elsewhere.
    this.cmd.op = op;
    this.endCommand();
    if (op === '\n') this.readHeredocs();
    return true;
  }

  readHeredocs() {
    while (this.heredocs.length) {
      const heredoc = this.heredocs.shift();
      const lines = [];
      while (this.i < this.s.length) {
        const newline = this.s.indexOf('\n', this.i);
        const line = this.s.slice(this.i, newline < 0 ? this.s.length : newline);
        this.i = newline < 0 ? this.s.length : newline + 1;
        const candidate = (heredoc.stripTabs ? line.replace(/^\t+/, '') : line).replace(/\r$/, '');
        if (candidate === heredoc.delimiter) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      heredoc.cmd.heredocs.push(body);
      if (heredoc.expands) this.scanExpansions(body);
    }
  }

  // Unquoted heredoc bodies still run $(...) and backticks.
  scanExpansions(body) {
    for (let j = 0; j < body.length; j++) {
      if (body[j] === '\\') j++;
      else if (body[j] === '$' && body[j + 1] === '(' && body[j + 2] !== '(') {
        const end = findClosing(body, j + 1);
        this.nested(body.slice(j + 2, end));
        j = end;
      } else if (body[j] === '`') {
        const end = body.indexOf('`', j + 1);
        if (end < 0) throw new ShellParseError('unterminated backtick in heredoc');
        this.nested(body.slice(j + 1, end));
        j = end;
      }
    }
  }

  nested(source) {
    this.commands.push(...parseShell(source, { dialect: this.dialect, depth: this.depth + 1 }));
  }

  ensureWord(quoted) {
    this.word ??= { text: '', dynamic: false, quoted: false };
    if (quoted) this.word.quoted = true;
    return this.word;
  }

  appendText(text) {
    this.ensureWord(false).text += text;
  }

  appendDynamic(text) {
    const word = this.ensureWord(false);
    word.text += text;
    word.dynamic = true;
  }

  endWord() {
    const word = this.word;
    this.word = null;
    if (!word) return;
    const op = this.redirect;
    this.redirect = null;
    if (op === '<<' || op === '<<-') {
      this.heredocs.push({
        delimiter: word.text,
        stripTabs: op === '<<-',
        expands: !word.quoted,
        cmd: this.cmd,
      });
    } else if (op) this.cmd.redirects.push({ op, target: word });
    else this.cmd.argv.push(word);
  }

  endCommand() {
    this.redirect = null;
    // A command inside `$(…)` runs in a shell of its own: its `cd` does not reach the line.
    if (this.depth) this.cmd.nested = true;
    if (this.cmd.argv.length || this.cmd.redirects.length) this.commands.push(this.cmd);
    this.cmd = newCommand();
  }
}

function newCommand() {
  return { argv: [], redirects: [], heredocs: [] };
}

// Heredoc bodies are skipped: their text is not shell syntax, and one quote in a commit message
// written that way would swallow the rest of the command.
function findClosing(s, open) {
  let depth = 0;
  // Inside `$((…))` a `<<` is a shift, not a heredoc.
  const arithmetic = s[open + 1] === '(';
  const pending = [];
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') i++;
    else if (c === "'") {
      i = s.indexOf("'", i + 1);
      if (i < 0) break;
    } else if (c === '"') {
      i = skipDoubleQuoted(s, i);
      if (i < 0) break;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
    else if (c === '<' && s[i + 1] === '<' && !arithmetic) {
      i = s[i + 2] === '<' ? i + 2 : heredocDelimiter(s, i, pending);
    } else if (c === '\n' && pending.length) i = skipHeredocBodies(s, i, pending);
  }
  throw new ShellParseError('unbalanced parentheses');
}

// Queues the delimiter that follows the `<<` at `at`; returns the index of its last character.
function heredocDelimiter(s, at, pending) {
  let i = at + 2;
  const stripTabs = s[i] === '-';
  if (stripTabs) i++;
  while (s[i] === ' ' || s[i] === '\t') i++;
  let delimiter = '';
  for (; i < s.length && !/[\s;&|()<>]/.test(s[i]); i++) {
    if (s[i] === "'" || s[i] === '"') {
      const end = s.indexOf(s[i], i + 1);
      if (end < 0) break;
      delimiter += s.slice(i + 1, end);
      i = end;
    } else if (s[i] === '\\' && i + 1 < s.length) delimiter += s[++i];
    else delimiter += s[i];
  }
  if (delimiter) pending.push({ delimiter, stripTabs });
  return i - 1;
}

// The bodies start after the newline at `at`; returns the index of the newline that ends the
// last delimiter line, or one past the end when a body never ends.
function skipHeredocBodies(s, at, pending) {
  let i = at + 1;
  while (pending.length) {
    const { delimiter, stripTabs } = pending.shift();
    let closed = false;
    while (!closed && i < s.length) {
      const newline = s.indexOf('\n', i);
      const end = newline < 0 ? s.length : newline;
      const line = s.slice(i, end).replace(/\r$/, '');
      i = end + 1;
      closed = (stripTabs ? line.replace(/^\t+/, '') : line) === delimiter;
    }
    if (!closed) return s.length;
  }
  return i - 1;
}

function skipDoubleQuoted(s, start) {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') return i;
  }
  return -1;
}
