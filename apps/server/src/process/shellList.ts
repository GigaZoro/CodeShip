interface ShellStep {
  readonly words: ReadonlyArray<string>;
  readonly separator: "&&" | "||" | ";" | "&" | "|" | null;
}

interface TokenizeOptions {
  /** Drop file redirections such as `> log` and `2>&1` from a command. One without a command is refused. */
  readonly redirections?: boolean;
}

const FD_NUMBER = /^\d+$/;

/** Only simple commands and list operators. Never guess at nested syntax. */
export function tokenizeShellList(
  input: string,
  options: TokenizeOptions = {},
): ReadonlyArray<ShellStep> | null {
  const command = input.replace(/\r\n/g, "\n");
  if (/[\r\0]/.test(command)) return null;
  const steps: Array<ShellStep> = [];
  let tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let redirected = false;
  let quote: "'" | '"' | null = null;

  const endToken = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };

  // Returns the index of the redirection's last character, or null when it is not a plain file redirection.
  const skipRedirection = (start: number): number | null => {
    const op = command[start];
    let i = start + 1;
    if (command[i] === "(" || (op === "<" && command[i] === "<")) return null;
    if (command[i] === op || command[i] === "|" || command[i] === "&" || command[i] === ">") i += 1;
    // zsh reads `>! file` as one operator, bash as a file named `!`.
    if (command[i] === "!") return null;
    while (command[i] === " " || command[i] === "\t") i += 1;
    let target = "";
    let targetQuote: "'" | '"' | null = null;
    for (; i < command.length; i += 1) {
      const ch = command[i]!;
      // Escapes and nested expansions move where the target ends.
      if (ch === "\\" || ch === "`" || (ch === "$" && /[{[('"]/.test(command[i + 1] ?? ""))) {
        return null;
      }
      if (targetQuote) {
        if (ch === targetQuote) targetQuote = null;
        else target += ch;
        continue;
      }
      if (ch === "'" || ch === '"') {
        targetQuote = ch;
        target += "\0";
        continue;
      }
      if (" \t\n;|&<>(){}".includes(ch)) break;
      target += ch;
    }
    if (targetQuote !== null || target === "") return null;
    // Bash reads `>&-word` as closing the descriptor, then `word` as the command.
    if (command[start + 1] === "&" && /^-./.test(target)) return null;
    return i - 1;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\") {
        const next = command[i + 1];
        if (next === undefined) return null;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
        } else if (next === "\n") {
          i += 1;
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === "$" && command[i + 1] === "{") {
        // The shell parses quotes nested in ${...}, so only a plain name or operator is safe.
        const close = command.indexOf("}", i + 2);
        if (close < 0 || /['"\\`${]/.test(command.slice(i + 2, close))) return null;
        current += command.slice(i, close + 1);
        i = close;
        continue;
      }
      if (ch === "`" || (ch === "$" && /[[(]/.test(command[i + 1] ?? ""))) return null;
      current += ch;
      continue;
    }
    // `&> log` stays two operators, as dash reads it: a background command, then a redirection.
    if (options.redirections && (ch === ">" || ch === "<")) {
      if (inToken && FD_NUMBER.test(current)) {
        current = "";
        inToken = false;
      }
      endToken();
      const end = skipRedirection(i);
      if (end === null) return null;
      i = end;
      redirected = true;
      continue;
    }
    if (ch === "\n") {
      endToken();
      // A newline ends a command, but a list operator before it continues the list.
      if (tokens.length > 0) {
        steps.push({ words: tokens, separator: ";" });
        tokens = [];
        redirected = false;
      } else if (redirected) return null;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === ";" || ch === "|" || ch === "&") {
      endToken();
      if (ch !== " " && ch !== "\t") {
        if (tokens.length === 0) return null;
        let separator: ShellStep["separator"] = ch;
        if (ch !== ";" && command[i + 1] === ch) {
          separator = ch === "|" ? "||" : "&&";
          i += 1;
        }
        steps.push({ words: tokens, separator });
        tokens = [];
        redirected = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) return null;
      if (next !== "\n") {
        current += next;
        inToken = true;
      }
      i += 1;
      continue;
    }
    if (
      (ch === "#" && !inToken) ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "`" ||
      (ch === "$" && /[[('"]/.test(command[i + 1] ?? ""))
    ) {
      return null;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  endToken();
  if (tokens.length > 0) {
    steps.push({ words: tokens, separator: null });
  } else {
    const last = steps.at(-1);
    if (redirected || last?.separator !== ";") return null;
    steps[steps.length - 1] = { words: last.words, separator: null };
  }
  return steps;
}
