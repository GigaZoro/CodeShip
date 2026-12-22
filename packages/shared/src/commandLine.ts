/**
 * Splits a pasted command line the way a shell would for plain words and quoted arguments.
 * Undefined means a quote was left open.
 */
export function splitCommandLine(line: string): ReadonlyArray<string> | undefined {
  return splitQuotedCommandLine(line)?.map((word) => word.text);
}

/** A word of a command line, and the part of it that was outside quotes. */
interface CommandLineWord {
  readonly text: string;
  readonly outsideQuotes: string;
}

/** `splitCommandLine`, keeping what was outside quotes. Undefined means a quote was left open. */
export function splitQuotedCommandLine(line: string): ReadonlyArray<CommandLineWord> | undefined {
  const words: Array<CommandLineWord> = [];
  let word = "";
  let outsideQuotes = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && line[index + 1] === '"') {
        word += '"';
        index += 1;
      } else word += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/u.test(char)) {
      if (started) words.push({ text: word, outsideQuotes });
      word = "";
      outsideQuotes = "";
      started = false;
    } else {
      word += char;
      outsideQuotes += char;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) words.push({ text: word, outsideQuotes });
  return words;
}

/** Joins words back into a line `splitCommandLine` reads the same way. */
export function joinCommandLine(words: ReadonlyArray<string>): string {
  return words
    .map((word) => {
      if (word !== "" && !/[\s"']/u.test(word)) return word;
      if (!word.includes("'")) return `'${word}'`;
      return `"${word.replaceAll('"', '\\"')}"`;
    })
    .join(" ");
}

const SHELL_BINARY_PREFIX_RE =
  /^(?:[^\s"';&|<>()$`*?[\]{}]+[\\/])?(?:ba|z|da|k|a)?sh(?:\.exe)?(?=\s)/u;
const GROUP_OR_KEYWORD_PREFIX_RE = /^(?:[({]\s*|(?:do|then|else|nohup)\s+)/u;
const ENV_ASSIGNMENT_NAME_RE = /^[A-Za-z_]\w*=/u;
const LONG_SHELL_FLAG_RE = /^--(?:login|norc|noprofile|posix|restricted)(?=\s)/u;
const SHORT_SHELL_FLAG_RE = /^-([a-zA-Z]+)(?=\s)/u;

function consumeShellWord(input: string): string | undefined {
  let index = 0;
  let quote: '"' | "'" | null = null;
  for (; index < input.length; index += 1) {
    const ch = input[index]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (/\s/u.test(ch)) break;
  }
  if (quote !== null || index === 0 || index >= input.length) return undefined;
  return input.slice(index).trimStart();
}

function consumeLeadingPrefixCommand(cursor: string): string | undefined {
  const simple = GROUP_OR_KEYWORD_PREFIX_RE.exec(cursor);
  if (simple !== null) return cursor.slice(simple[0].length).trimStart();

  if (ENV_ASSIGNMENT_NAME_RE.test(cursor)) {
    return consumeShellWord(cursor);
  }

  const head = /^([A-Za-z_][\w.-]*)(?=\s)/u.exec(cursor);
  if (head === null) return undefined;
  const cmd = head[1]!;
  let rest = cursor.slice(cmd.length).trimStart();

  if (cmd === "time") {
    if (/^-p(?=\s)/u.test(rest)) rest = rest.slice(2).trimStart();
    return rest;
  }
  if (cmd === "env") {
    while (rest.length > 0) {
      if (/^-(?:i|0|-ignore-environment)(?=\s)/u.test(rest)) {
        rest = rest.replace(/^\S+\s+/u, "");
        continue;
      }
      if (/^(?:-u|--unset)(?=\s)/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+\s+/u, "");
        const afterArg = consumeShellWord(afterFlag);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (/^(?:-u\S+|--unset=\S+)(?=\s)/u.test(rest) || ENV_ASSIGNMENT_NAME_RE.test(rest)) {
        const afterWord = consumeShellWord(rest);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      break;
    }
    return rest;
  }
  if (cmd === "sudo") {
    while (rest.length > 0) {
      if (/^-[EHn]+(?=\s)/u.test(rest)) {
        rest = rest.replace(/^\S+\s+/u, "");
        continue;
      }
      if (/^(?:-u|-g)(?=\s)/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+\s+/u, "");
        const afterArg = consumeShellWord(afterFlag);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (/^-(?:u|g)\S+(?=\s)/u.test(rest)) {
        const afterWord = consumeShellWord(rest);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      break;
    }
    return rest;
  }
  if (cmd === "nice") {
    if (/^(?:-n|--adjustment)(?=\s)/u.test(rest)) {
      const afterFlag = rest.replace(/^\S+\s+/u, "");
      return consumeShellWord(afterFlag);
    }
    if (/^(?:-n\S+|-\d+|--adjustment=\S+)(?=\s)/u.test(rest)) {
      return consumeShellWord(rest);
    }
    return rest;
  }
  if (cmd === "timeout") {
    while (rest.length > 0) {
      if (/^(?:--foreground|--preserve-status|-v|--verbose)(?=\s)/u.test(rest)) {
        rest = rest.replace(/^\S+\s+/u, "");
        continue;
      }
      if (/^(?:-s|--signal|-k|--kill-after)(?=\s)/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+\s+/u, "");
        const afterArg = consumeShellWord(afterFlag);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (/^(?:-(?:s|k)\S+|--signal=\S+|--kill-after=\S+)(?=\s)/u.test(rest)) {
        const afterWord = consumeShellWord(rest);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      break;
    }
    // Consume the required duration operand.
    return consumeShellWord(rest);
  }
  return undefined;
}

function stripShellWrapperPrefix(
  input: string,
  allowLeadingCommandPrefixes: boolean,
): string | undefined {
  let cursor = input.trimStart();
  if (allowLeadingCommandPrefixes) {
    while (cursor.length > 0) {
      const next = consumeLeadingPrefixCommand(cursor);
      if (next === undefined || next.length >= cursor.length) break;
      cursor = next;
    }
  }
  const binary = SHELL_BINARY_PREFIX_RE.exec(cursor);
  if (binary === null) return undefined;
  cursor = cursor.slice(binary[0].length).trimStart();
  let sawCommandFlag = false;
  while (cursor.length > 0) {
    if (sawCommandFlag) {
      // Support legacy `sh -c -l "<script>"` form alongside `sh -lc` / `sh -l -c`.
      if (/^-l(?=\s)/u.test(cursor)) {
        cursor = cursor.slice(2).trimStart();
      }
      return cursor;
    }
    const longFlag = LONG_SHELL_FLAG_RE.exec(cursor);
    if (longFlag !== null) {
      cursor = cursor.slice(longFlag[0].length).trimStart();
      continue;
    }
    const shortFlag = SHORT_SHELL_FLAG_RE.exec(cursor);
    if (shortFlag === null) return undefined;
    const letters = shortFlag[1]!;
    cursor = cursor.slice(shortFlag[0].length).trimStart();
    if (letters.includes("o")) {
      if (letters.includes("c")) return undefined;
      const optionName = /^\S+(?=\s)/u.exec(cursor);
      if (optionName === null) return undefined;
      cursor = cursor.slice(optionName[0].length).trimStart();
      continue;
    }
    if (letters.includes("c")) {
      sawCommandFlag = true;
      continue;
    }
  }
  return undefined;
}

export interface UnwrappedShellWrapper {
  readonly script: string;
  readonly trailing: string;
}

/**
 * Splits a POSIX shell wrapper (`<shell> [flags...] -c|-lc <script> [trailing...]`) into its
 * unwrapped script word and trailing shell text. Returns `undefined` for non-wrappers, malformed
 * quotes/escapes, or disallowed unquoted expansions/outer substitutions.
 */
export function parseShellWrapperScript(
  input: string,
  options?: {
    readonly allowOuterCommandSubstitution?: boolean;
    readonly allowLeadingCommandPrefixes?: boolean;
  },
): UnwrappedShellWrapper | undefined {
  const rawRest = stripShellWrapperPrefix(input, options?.allowLeadingCommandPrefixes === true);
  if (rawRest === undefined) return undefined;
  const rest = rawRest.trim();
  if (rest === "") return undefined;
  const allowOuterSubst = options?.allowOuterCommandSubstitution === true;
  let out = "";
  let quote: '"' | "'" | null = null;
  let consumedWord = false;
  let index = 0;
  for (; index < rest.length; index += 1) {
    const char = rest[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else out += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        continue;
      }
      if (!allowOuterSubst && (char === "`" || (char === "$" && rest[index + 1] === "("))) {
        return undefined;
      }
      if (char === "\\") {
        const next = rest[index + 1];
        if (next === undefined) return undefined;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
          index += 1;
        } else if (next === "\n") {
          index += 1;
        } else {
          out += `\\${next}`;
          index += 1;
        }
        continue;
      }
      out += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      consumedWord = true;
      continue;
    }
    if (char === "\\") {
      const next = rest[index + 1];
      if (next === undefined) return undefined;
      if (next !== "\n") out += next;
      consumedWord = true;
      index += 1;
      continue;
    }
    if (/[\s;&|<>()]/u.test(char)) {
      if (!consumedWord) return undefined;
      break;
    }
    if (/[$`*?[\]{}~#]/u.test(char)) return undefined;
    out += char;
    consumedWord = true;
  }
  if (quote !== null || !consumedWord) return undefined;
  return {
    script: out,
    trailing: rest
      .slice(index)
      .replace(/^[ \t]+/u, "")
      .trimEnd(),
  };
}

/**
 * Unwraps a single-argument POSIX shell wrapper such as Codex's `/bin/zsh -lc "<script>"` (including
 * non-FHS shell paths such as Nix or Linuxbrew) when the script argument is one self-contained word
 * with no trailing shell tokens.
 */
export function unwrapShellWrapperScript(
  input: string,
  options?: { readonly allowOuterCommandSubstitution?: boolean },
): string {
  const parsed = parseShellWrapperScript(input, options);
  return parsed !== undefined && parsed.trailing === "" ? parsed.script : input;
}
