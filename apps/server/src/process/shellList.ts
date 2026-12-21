interface ShellStep {
  readonly words: ReadonlyArray<string>;
  readonly separator: "&&" | "||" | ";" | "&" | "|" | null;
}

/** Only simple commands and list operators. Never guess at nested syntax or redirections. */
export function tokenizeShellList(command: string): ReadonlyArray<ShellStep> | null {
  if (/[\r\n\0]/.test(command)) return null;
  const steps: Array<ShellStep> = [];
  let tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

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
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return null;
      current += ch;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === ";" || ch === "|" || ch === "&") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      if (ch !== " " && ch !== "\t") {
        if (tokens.length === 0) return null;
        let separator: ShellStep["separator"] = ch;
        if (ch !== ";" && command[i + 1] === ch) {
          separator = ch === "|" ? "||" : "&&";
          i += 1;
        }
        steps.push({ words: tokens, separator });
        tokens = [];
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
      current += next;
      inToken = true;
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
      (ch === "$" && command[i + 1] === "(")
    ) {
      return null;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  if (tokens.length === 0) return null;
  steps.push({ words: tokens, separator: null });
  return steps;
}
