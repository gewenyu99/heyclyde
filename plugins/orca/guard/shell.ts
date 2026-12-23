// Reads a shell command the way sh, bash and zsh would, far enough to know which programs it runs. It never runs anything.

/** `open` marks a word with something in it that only the shell can fill in, such as $NAME or $(cmd). */
export type Word = { text: string; open: boolean };
export type Simple = {
  words: Word[];
  /** Where its input comes from, when that isn't the terminal. */
  stdin?: { pipe: true } | { text: string; open: boolean };
  /** Files it writes with > or >>. */
  writes: Word[];
};

/** The command can't be read, so the guard can't say what it does. */
export class Unreadable extends Error {}

type Vars = Map<string, Word>;
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "esac", "!", "{", "}", "time", "coproc"]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const DECLARES = new Set(["export", "declare", "local", "readonly", "typeset"]);

/** Every command the script would run, in order, including those inside $(...), `...`, <(...) and ( ... ). */
export function commands(script: string, vars: Vars = new Map(), depth = 0): Simple[] {
  if (depth > 12) throw new Unreadable("it's nested too deep");
  if (script.length > 200_000) throw new Unreadable("it's too long");
  const s = script.replace(/\\\r?\n/g, ""), out: Simple[] = [];
  let i = 0, cur: Simple = { words: [], writes: [] }, piped = false;
  let word = null as Word | null;
  let target: "write" | "read" | "herestring" | null = null;
  /** How many ( are open. A ) without one ends a case pattern. */
  let round = 0;
  const heredocs: { cmd: Simple; end: string; literal: boolean; tabs: boolean }[] = [];
  const add = (text: string, open = false) => {
    word ??= { text: "", open: false };
    word.text += text;
    word.open ||= open;
  };
  const inner = (text: string) => out.push(...commands(text, new Map(vars), depth + 1));

  function endWord() {
    if (!word) return;
    const w = word;
    word = null;
    if (target === "write") cur.writes.push(w);
    else if (target === "herestring") cur.stdin = { text: w.text, open: w.open };
    else if (target === null) cur.words.push(w);
    target = null;
  }
  function endCommand(pipe = false) {
    endWord();
    target = null;
    const words = cur.words;
    while (words.length && !words[0].open && RESERVED.has(words[0].text)) words.shift();
    // Leading NAME=value words set variables. With a command after them they only last for that command.
    let n = 0;
    while (n < words.length && ASSIGN.test(words[n].text)) n++;
    const declares = words.length > 0 && DECLARES.has(words[0].text);
    for (const w of declares ? words.slice(1) : n === words.length ? words : []) {
      const name = ASSIGN.exec(w.text)?.[1];
      if (name) vars.set(name, { text: w.text.slice(w.text.indexOf("=") + 1), open: w.open });
    }
    const run: Simple = { ...cur, words: words.slice(n) };
    if (piped && !run.stdin) run.stdin = { pipe: true };
    if (run.words.length || run.writes.length) out.push(run);
    // A heredoc's body comes later, so it must land on the command that was kept.
    for (const h of heredocs) if (h.cmd === cur) h.cmd = run;
    cur = { words: [], writes: [] }, piped = pipe;
  }
  /** The text up to the bracket that closes the one just opened, skipping quoted ones. */
  function until(close: string, open: string): string {
    const from = i;
    let level = 1;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === "\\") i++;
      else if (c === "'") {
        const end = s.indexOf("'", i + 1);
        if (end < 0) throw new Unreadable("a quote isn't closed");
        i = end;
      } else if (c === '"') {
        for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === "\\") i++;
      } else if (c === open) level++;
      else if (c === close && --level === 0) return s.slice(from, i++);
    }
    throw new Unreadable("a bracket isn't closed");
  }
  /** Just after a $. Adds what it stands for to the word. */
  function dollar(inQuotes: boolean) {
    const c = s[i];
    if (c === "(") {
      i++;
      inner(until(")", "("));
      return add("$()", true);
    }
    if (c === "{") {
      i++;
      const body = until("}", "{"), name = NAME.exec(body)?.[0];
      if (name !== body) {
        substitutions(body);
        return add("${}", true);
      }
      return variable(name, inQuotes);
    }
    if (c === "'" && !inQuotes) {
      i++;
      let text = "";
      for (; i < s.length && s[i] !== "'"; i++) text += s[i] === "\\" ? s[i++] + (s[i] ?? "") : s[i];
      if (i++ >= s.length) throw new Unreadable("a quote isn't closed");
      return add(escapes(text));
    }
    if (c === '"' && !inQuotes) return; // $"..." reads like "..."
    const name = NAME.exec(s.slice(i, i + 200))?.[0];
    if (name) {
      i += name.length;
      return variable(name, inQuotes);
    }
    if (c && /[0-9@*#?$!-]/.test(c)) {
      i++;
      return add(`$${c}`, true);
    }
    add("$");
  }
  function variable(name: string, inQuotes: boolean) {
    const value = vars.get(name);
    if (!value || value.open) return add(`$${name}`, true);
    if (inQuotes) return add(value.text);
    // Unquoted, a value with spaces in it becomes several words.
    value.text.split(/\s+/).forEach((part, n) => {
      if (n) endWord();
      if (part) add(part);
    });
  }
  /** Runs through text that isn't a script itself but may hold $(...) or `...`. */
  function substitutions(text: string) {
    for (let k = 0; k < text.length; k++) {
      if (text[k] === "\\") k++;
      else if (text[k] === "`" || (text[k] === "$" && text[k + 1] === "(")) return inner(`: "${text.slice(k).replace(/"/g, '\\"')}"`);
    }
  }
  function backtick() {
    let text = "";
    for (; i < s.length && s[i] !== "`"; i++) text += s[i] === "\\" && /[`\\$]/.test(s[i + 1] ?? "") ? s[++i] : s[i];
    if (i++ >= s.length) throw new Unreadable("a backtick isn't closed");
    inner(text);
    add("$()", true);
  }
  function readHeredocs() {
    for (const h of heredocs.splice(0)) {
      let body = "", closed = false;
      while (i < s.length) {
        const end = s.indexOf("\n", i), line = s.slice(i, end < 0 ? s.length : end);
        i = end < 0 ? s.length : end + 1;
        if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.end) {
          closed = true;
          break;
        }
        body += line + "\n";
      }
      if (!closed && !body) throw new Unreadable("a heredoc isn't closed");
      const open = !h.literal && /[$`]/.test(body);
      if (open) substitutions(body);
      h.cmd.stdin = { text: body, open };
    }
  }

  while (i < s.length) {
    const c = s[i++];
    if (c === "\\") {
      if (i < s.length) add(s[i++]);
    } else if (c === "'") {
      const end = s.indexOf("'", i);
      if (end < 0) throw new Unreadable("a quote isn't closed");
      add(s.slice(i, end));
      i = end + 1;
    } else if (c === '"') {
      add("");
      for (;;) {
        if (i >= s.length) throw new Unreadable("a quote isn't closed");
        const d = s[i++];
        if (d === '"') break;
        if (d === "\\") {
          const e = s[i++] ?? "";
          add(/["\\$`]/.test(e) ? e : `\\${e}`);
        } else if (d === "$") dollar(true);
        else if (d === "`") backtick();
        else add(d);
      }
    } else if (c === "$") dollar(false);
    else if (c === "`") backtick();
    else if (c === "#" && !word) {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "\n") {
      endCommand();
      readHeredocs();
    } else if (/\s/.test(c)) endWord();
    else if (c === ";") endCommand();
    else if (c === ")") {
      if (round) round--, endCommand();
      else word = null, target = null, cur = { words: [], writes: [] };
    } else if (c === "(") {
      if (word && ASSIGN.exec(word.text)?.[0] === word.text) {
        substitutions(until(")", "("));
        add("", true);
        continue;
      }
      // name() { ... } defines a function. Its body is read as if it ran here.
      round++;
      endCommand();
    } else if (c === "|") {
      if (s[i] === "|") i++, endCommand();
      else {
        if (s[i] === "&") i++;
        endCommand(true);
      }
    } else if (c === "&") {
      if (s[i] === ">") {
        i++;
        if (s[i] === ">") i++;
        endWord();
        target = "write";
      } else {
        if (s[i] === "&") i++;
        endCommand();
      }
    } else if (c === "<" || c === ">") {
      if (s[i] === "(") {
        i++;
        inner(until(")", "("));
        add("$()", true);
        continue;
      }
      // A number right before it names the stream, and isn't a word.
      if (word && /^\d+$/.test(word.text)) word = null;
      endWord();
      if (c === ">") {
        if (s[i] === ">" || s[i] === "|") i++;
        if (s[i] === "&") {
          i++;
          if (/[\d-]/.test(s[i] ?? "")) {
            while (/[\d-]/.test(s[i] ?? "")) i++;
            continue;
          }
        }
        target = "write";
      } else if (s[i] === "<") {
        i++;
        if (s[i] === "<") i++, target = "herestring";
        else {
          const tabs = s[i] === "-";
          if (tabs) i++;
          while (/[ \t]/.test(s[i] ?? "")) i++;
          // Read the end word here, so its quotes are known when it's stored.
          const m = /^(['"]?)([^\s'"<>|&;()]+)\1/.exec(s.slice(i, i + 200)) ?? /^(\\)([^\s<>|&;()]+)/.exec(s.slice(i, i + 200));
          if (!m) throw new Unreadable("a heredoc has no end word");
          i += m[0].length;
          heredocs.push({ cmd: cur, end: m[2], literal: m[1] !== "", tabs });
        }
      } else {
        if (s[i] === "&" || s[i] === ">") i++;
        target = "read";
      }
    } else add(c, /[*?\[{]/.test(c) && cur.words.length === 0 && s[i] !== " " && s[i] !== "\n" && c !== "[");
  }
  endCommand();
  if (heredocs.length) throw new Unreadable("a heredoc isn't closed");
  return out;
}

function escapes(text: string): string {
  const plain: Record<string, string> = { n: "\n", t: "\t", r: "\r", e: "\x1b", E: "\x1b", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return text.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|.)/gs, (_, e: string) => {
    if (/^[xuU]./.test(e)) return String.fromCodePoint(Math.min(parseInt(e.slice(1), 16), 0x10ffff));
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return plain[e] ?? e;
  });
}
