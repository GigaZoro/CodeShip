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

const COMMAND_CWD_KEYS = ["cwd", "workdir", "working_directory", "workingDirectory"] as const;

/** Normalizes a provider-supplied command working directory, dropping blank values. */
export function normalizeCommandCwd(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Extracts the first non-blank working directory string from a tool input record. */
export function extractCommandCwd(record: unknown): string | undefined {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const obj = record as Readonly<Record<string, unknown>>;
  for (const key of COMMAND_CWD_KEYS) {
    const cwd = normalizeCommandCwd(obj[key]);
    if (cwd !== undefined) return cwd;
  }
  return undefined;
}

const SHELL_BINARY_PREFIX_STRICT_RE =
  /^(?:[^\s"';&|<>()$`*?[\]{}]+[\\/])?(?:ba|z|da|k|a)?sh(?:\.exe)?(?=[ \t])/u;
const SHELL_BINARY_PREFIX_LOOSE_RE =
  /^(?:[^\s"';&|<>()`*?[\]]+[\\/])?(?:ba|z|da|k|a)?sh(?:\.exe)?(?=[ \t])/u;
const PREFIX_COMMAND_HEAD_STRICT_RE =
  /^(?:[^\s"';&|<>()$`*?[\]{}]+[\\/])?([A-Za-z_][\w.-]*)(?=[ \t])/u;
const PREFIX_COMMAND_HEAD_LOOSE_RE = /^(?:[^\s"';&|<>()`*?[\]]+[\\/])?([A-Za-z_][\w.-]*)(?=[ \t])/u;
const GROUP_OR_KEYWORD_PREFIX_RE =
  /^(?:[({][ \t]*|(?:do|then|else|if|elif|while|until|!|nohup)[ \t]+)/u;
const ENV_ASSIGNMENT_NAME_RE = /^[A-Za-z_]\w*=/u;
const LONG_SHELL_FLAG_RE = /^--(?:login|norc|noprofile|posix|restricted)(?=[ \t])/u;
const SHORT_SHELL_FLAG_RE = /^-([a-zA-Z]+)(?=[ \t])/u;
const MAX_SUBST_SCAN_DEPTH = 16;

function trimLeadingHorizontalSpace(input: string): string {
  return input.replace(/^[ \t]+/u, "");
}

export interface ShellHeredocOpener {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly length: number;
}

/** Parses a POSIX heredoc opener (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<\EOF`, `<<-'EOF'`). */
export function parseShellHeredocOpener(script: string, index: number): ShellHeredocOpener | null {
  // `<<<` is a here-string at each of its characters, so its last two are no heredoc opener. In
  // `\<<<EOF` the first `<` is plain text and a heredoc follows it.
  if (
    script[index] !== "<" ||
    script[index + 1] !== "<" ||
    script[index + 2] === "<" ||
    (script[index - 1] === "<" && script[index - 2] !== "\\")
  ) {
    return null;
  }
  let cursor = index + 2;
  const stripTabs = script[cursor] === "-";
  if (stripTabs) cursor += 1;
  while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) {
    cursor += 1;
  }
  let delimiter = "";
  let quote: "'" | '"' | null = null;
  while (cursor < script.length) {
    const ch = script[cursor]!;
    if (quote === "'") {
      if (ch === "\n" || ch === "\r") return null;
      if (ch === "'") quote = null;
      else delimiter += ch;
      cursor += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === "\n" || ch === "\r") return null;
      if (ch === "\\") {
        const next = script[cursor + 1];
        if (next === undefined || next === "\n" || next === "\r") return null;
        delimiter += next;
        cursor += 2;
        continue;
      }
      if (ch === '"') quote = null;
      else delimiter += ch;
      cursor += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cursor += 1;
      continue;
    }
    if (ch === "\\") {
      const next = script[cursor + 1];
      if (next === undefined || next === "\n" || next === "\r") return null;
      delimiter += next;
      cursor += 2;
      continue;
    }
    if (/[\s;&|<>()#]/u.test(ch)) break;
    delimiter += ch;
    cursor += 1;
  }
  if (quote !== null || delimiter.length === 0) return null;
  return { delimiter, stripTabs, length: cursor - index };
}

/**
 * Consumes heredoc body lines starting right after the opener line's newline, returning the index
 * immediately after the final terminator line (or `script.length` if unterminated).
 */
export function consumeShellHeredocBodies(
  script: string,
  afterNewlineIndex: number,
  heredocs: ReadonlyArray<Pick<ShellHeredocOpener, "delimiter" | "stripTabs">>,
): number {
  let index = afterNewlineIndex;
  for (const heredoc of heredocs) {
    while (index < script.length) {
      const lineEnd = script.indexOf("\n", index);
      const nextIndex = lineEnd === -1 ? script.length : lineEnd + 1;
      const rawLine = script.slice(index, nextIndex);
      index = nextIndex;
      const trimmed = rawLine.replace(/\r?\n$/u, "");
      const candidate = heredoc.stripTabs ? trimmed.replace(/^\t+/u, "") : trimmed;
      if (candidate === heredoc.delimiter) break;
    }
  }
  return index;
}

/** Characters the shell scanners visited, so tests can hold them to linear work. */
export interface ShellScanWork {
  steps: number;
}

export interface ShellScanState {
  /** Counted from the script's end, so one state also serves every suffix of the script. */
  readonly closeParenFromEnd: number;
  readonly closeBraceFromEnd: number;
  readonly closeConditionalFromEnd: number;
  readonly backtickFromEnd: number;
  readonly singleQuoteFromEnd: number;
  /** Remaining loop steps allowed across unsuccessful scans, guaranteeing strict O(N) runtime. */
  failedStepsRemaining: number;
  readonly work: ShellScanWork;
}

/** Creates shared linear-time failure-bound state for scanning one shell string. */
export function createShellScanState(
  script: string,
  work: ShellScanWork = { steps: 0 },
): ShellScanState {
  return {
    closeParenFromEnd: script.length - script.lastIndexOf(")"),
    closeBraceFromEnd: script.length - script.lastIndexOf("}"),
    closeConditionalFromEnd: script.length - script.lastIndexOf("]]"),
    backtickFromEnd: script.length - script.lastIndexOf("`"),
    singleQuoteFromEnd: script.length - script.lastIndexOf("'"),
    failedStepsRemaining: Math.max(script.length * 2, 16_384),
    work,
  };
}

function chargeFailedScan(state: ShellScanState, steps: number): undefined {
  state.failedStepsRemaining = Math.max(0, state.failedStepsRemaining - steps);
  return undefined;
}

/** Scans an ANSI-C quoted word (`$'...'`) starting at `$`, returning its closing `'` index. */
export function scanAnsiCQuotedEnd(
  script: string,
  start: number,
  state: ShellScanState = createShellScanState(script),
): number | undefined {
  if (script[start] !== "$" || script[start + 1] !== "'") return undefined;
  return scanEscapableEnd(script, start + 2, "'", state.singleQuoteFromEnd, state);
}

/** The first unescaped `close` from `bodyStart` on. */
function scanEscapableEnd(
  input: string,
  bodyStart: number,
  close: "'" | "`",
  lastCloseFromEnd: number,
  state: ShellScanState,
): number | undefined {
  if (input.length - bodyStart < lastCloseFromEnd) return undefined;
  let steps = 0;
  for (let index = bodyStart; index < input.length; index += 1) {
    steps += 1;
    if (steps > state.failedStepsRemaining) return chargeFailedScan(state, steps);
    state.work.steps += 1;
    const ch = input[index]!;
    if (ch === close) return index;
    if (ch === "\\") index += 1;
  }
  return chargeFailedScan(state, steps);
}

function decodeAnsiCEscapes(raw: string): string {
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (ch !== "\\" || index + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[index + 1]!;
    index += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "a":
        out += "\x07";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "v":
        out += "\v";
        break;
      case "e":
      case "E":
        out += "\x1b";
        break;
      case "'":
      case '"':
      case "\\":
        out += next;
        break;
      case "x": {
        const hex = /^[0-9a-fA-F]{1,2}/u.exec(raw.slice(index + 1))?.[0];
        if (hex !== undefined) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += hex.length;
        } else {
          out += "\\x";
        }
        break;
      }
      default:
        out += `\\${next}`;
        break;
    }
  }
  return out;
}

/** Scans a backtick substitution starting at `` ` ``, returning its closing `` ` `` index. */
export function scanShellBacktickEnd(
  input: string,
  start: number,
  state: ShellScanState = createShellScanState(input),
): number | undefined {
  return scanEscapableEnd(input, start + 1, "`", state.backtickFromEnd, state);
}

/**
 * The closing index of the arithmetic group whose `((` starts at `start`. As in bash, `((` opens
 * arithmetic only when its inner `(` closes right before the outer `)`; `((a); (b))` is a subshell
 * inside another one.
 */
export function scanArithmeticGroupEnd(
  input: string,
  start: number,
  depth = 0,
  state: ShellScanState = createShellScanState(input),
): number | undefined {
  if (input[start] !== "(" || input[start + 1] !== "(") return undefined;
  const innerEnd = scanBalancedShellGroup(input, start + 2, "(", ")", depth, state, true);
  if (innerEnd === undefined) return undefined;
  return input[innerEnd + 1] === ")" ? innerEnd + 1 : chargeFailedScan(state, innerEnd - start);
}

/**
 * Scans a shell group (`$(...)`, `${...}`, `<(...)`, `>(...)`, `((...))`, `[[ ... ]]`) starting
 * after its opening delimiter; returns the index of its last character or `undefined` when unclosed
 * or capped. `]]` closes only as a word of its own, so `)]]` and `]]>log` close and `a]]` does not.
 */
export function scanBalancedShellGroup(
  input: string,
  bodyStart: number,
  open: "(" | "{" | "[[",
  close: ")" | "}" | "]]",
  depth = 0,
  state: ShellScanState = createShellScanState(input),
  arithmetic = false,
): number | undefined {
  if (depth > MAX_SUBST_SCAN_DEPTH) return undefined;
  const lastCloseFromEnd = {
    ")": state.closeParenFromEnd,
    "}": state.closeBraceFromEnd,
    "]]": state.closeConditionalFromEnd,
  }[close];
  if (input.length - bodyStart < lastCloseFromEnd) return undefined;
  if (open === "(" && !arithmetic) {
    const arithmeticEnd = scanArithmeticGroupEnd(input, bodyStart - 1, depth, state);
    if (arithmeticEnd !== undefined) return arithmeticEnd;
  }
  let nesting = 1;
  let quote: '"' | "'" | null = null;
  let atWordBoundary = true;
  let steps = 0;
  const pendingHeredocs: Array<Pick<ShellHeredocOpener, "delimiter" | "stripTabs">> = [];
  const spend = (count: number) => {
    steps += count;
    state.work.steps += count;
  };
  const fail = () => chargeFailedScan(state, steps);
  for (let index = bodyStart; index < input.length; index += 1) {
    if (steps >= state.failedStepsRemaining) return fail();
    spend(1);
    const ch = input[index]!;
    if (quote !== "'" && ch === "\\") {
      if (input[index + 1] === "\n") {
        index += 1;
        continue;
      }
      if (input[index + 1] === "\r" && input[index + 2] === "\n") {
        index += 2;
        continue;
      }
    }
    if (
      open === "(" &&
      !arithmetic &&
      quote === null &&
      ch === "\n" &&
      pendingHeredocs.length > 0
    ) {
      const nextIndex = consumeShellHeredocBodies(input, index + 1, pendingHeredocs);
      spend(nextIndex - (index + 1));
      pendingHeredocs.length = 0;
      index = nextIndex - 1;
      atWordBoundary = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (index + 1 >= input.length) return fail();
        index += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "$" && input[index + 1] === "(") {
        const end = scanBalancedShellGroup(input, index + 2, "(", ")", depth + 1, state);
        if (end === undefined) return fail();
        index = end;
        continue;
      }
      if (ch === "$" && input[index + 1] === "{") {
        const end = scanBalancedShellGroup(input, index + 2, "{", "}", depth + 1, state);
        if (end === undefined) return fail();
        index = end;
        continue;
      }
      if (ch === "`") {
        const end = scanShellBacktickEnd(input, index, state);
        if (end === undefined) return fail();
        index = end;
        continue;
      }
      continue;
    }
    if (open !== "{" && !arithmetic && ch === "#" && atWordBoundary) {
      const lineEnd = input.indexOf("\n", index);
      if (lineEnd === -1) {
        spend(input.length - index);
        return fail();
      }
      spend(lineEnd - index);
      index = lineEnd - 1;
      continue;
    }
    if (ch === "$" && input[index + 1] === "'") {
      const end = scanAnsiCQuotedEnd(input, index, state);
      if (end === undefined) return fail();
      index = end;
      atWordBoundary = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atWordBoundary = false;
      continue;
    }
    if (ch === "\\") {
      if (index + 1 >= input.length) return fail();
      index += 1;
      atWordBoundary = false;
      continue;
    }
    if (open === "(" && !arithmetic && input.startsWith("<<<", index)) {
      index += 2;
      atWordBoundary = false;
      continue;
    }
    if (open === "(" && !arithmetic && ch === "<" && input[index + 1] === "<") {
      const opener = parseShellHeredocOpener(input, index);
      if (opener !== null) {
        pendingHeredocs.push({ delimiter: opener.delimiter, stripTabs: opener.stripTabs });
        index += opener.length - 1;
        atWordBoundary = false;
        continue;
      }
    }
    if (open !== "{" && !arithmetic && (ch === "<" || ch === ">") && input[index + 1] === "(") {
      const end = scanBalancedShellGroup(input, index + 2, "(", ")", depth + 1, state);
      if (end === undefined) return fail();
      index = end;
      atWordBoundary = false;
      continue;
    }
    if (open === "(" && !arithmetic && ch === "(") {
      const end = scanArithmeticGroupEnd(input, index, depth + 1, state);
      if (end !== undefined) {
        index = end;
        atWordBoundary = false;
        continue;
      }
    }
    if (ch === "$" && input[index + 1] === "(") {
      const end = scanBalancedShellGroup(input, index + 2, "(", ")", depth + 1, state);
      if (end === undefined) return fail();
      index = end;
      atWordBoundary = false;
      continue;
    }
    if (ch === "$" && input[index + 1] === "{") {
      const end = scanBalancedShellGroup(input, index + 2, "{", "}", depth + 1, state);
      if (end === undefined) return fail();
      index = end;
      atWordBoundary = false;
      continue;
    }
    if (ch === "`") {
      const end = scanShellBacktickEnd(input, index, state);
      if (end === undefined) return fail();
      index = end;
      atWordBoundary = false;
      continue;
    }
    if (open === "[[") {
      // A shell accepts neither here, so the text is no conditional: its commands stay commands.
      if (ch === ";" || (ch === "&" && input[index - 1] !== "&" && input[index + 1] !== "&")) {
        return fail();
      }
      if (atWordBoundary && /^\]\](?=[\s;&|()<>]|$)/u.test(input.slice(index, index + 3))) {
        return index + 1;
      }
    }
    if (ch === open) {
      nesting += 1;
      atWordBoundary = true;
      continue;
    }
    if (ch === close) {
      nesting -= 1;
      if (nesting === 0) return index;
      atWordBoundary = true;
      continue;
    }
    atWordBoundary = /[\s;&|<>()]/u.test(ch);
  }
  return fail();
}

/** Where the shell word that starts `input` ends, or undefined when it is left open. */
function shellWordEnd(
  input: string,
  allowUnquotedExpansions: boolean,
  state: ShellScanState,
): number | undefined {
  let index = 0;
  let quote: '"' | "'" | null = null;
  for (; index < input.length; index += 1) {
    state.work.steps += 1;
    const ch = input[index]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (allowUnquotedExpansions && (ch === "$" || ch === "`" || ch === "(")) {
      let end: number | undefined;
      let opens = true;
      if (ch === "`") end = scanShellBacktickEnd(input, index, state);
      else if (ch === "$" && input[index + 1] === "(")
        end = scanBalancedShellGroup(input, index + 2, "(", ")", 0, state);
      else if (ch === "$" && input[index + 1] === "{")
        end = scanBalancedShellGroup(input, index + 2, "{", "}", 0, state);
      else if (quote === null && ch === "$" && input[index + 1] === "'")
        end = scanAnsiCQuotedEnd(input, index, state);
      // An array value, as in `names=(a b)`, is part of its assignment's word.
      else if (quote === null && ch === "(" && input[index - 1] === "=")
        end = scanBalancedShellGroup(input, index + 1, "(", ")", 0, state);
      else opens = false;
      if (end !== undefined) {
        index = end;
        continue;
      }
      if (opens && quote === null) return undefined;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/[ \t\r\n]/u.test(ch)) break;
  }
  return quote === null ? Math.min(index, input.length) : undefined;
}

function consumeShellWord(
  input: string,
  allowUnquotedExpansions: boolean,
  state: ShellScanState,
): string | undefined {
  const end = shellWordEnd(input, allowUnquotedExpansions, state);
  if (end === undefined || end === 0 || end >= input.length) return undefined;
  if (input[end] === "\r" || input[end] === "\n") return undefined;
  return trimLeadingHorizontalSpace(input.slice(end));
}

const DECLARE_COMMAND_RE = /^(?:export|local|readonly|declare|typeset)(?=[ \t]|$)/u;
const ASSIGNMENT_WORD_RE = /^([A-Za-z_]\w*)(?:\[[^\]\s]*\])?\+?=/u;

/**
 * The variables a command does nothing but assign, as `A=1 B=$x` or `export A=1` does. Undefined
 * when it runs or prints something, as `A=1 make` and `declare -p A` do.
 */
export function shellAssignmentNames(
  command: string,
  work?: ShellScanWork,
): ReadonlyArray<string> | undefined {
  let rest = command.trim();
  const state = createShellScanState(rest, work);
  const declares = DECLARE_COMMAND_RE.exec(rest);
  if (declares !== null) {
    rest = rest.slice(declares[0].length).trimStart();
    for (;;) {
      const flags = /^[-+]([A-Za-z]+)(?=[ \t]|$)/u.exec(rest);
      if (flags === null) break;
      // `-p` prints, `-f`/`-F` name functions, and `-n` makes one name stand for another.
      if (/[pfFn]/u.test(flags[1]!)) return undefined;
      rest = rest.slice(flags[0].length).trimStart();
    }
  }
  const names: Array<string> = [];
  while (rest.length > 0) {
    const assigned = ASSIGNMENT_WORD_RE.exec(rest);
    const named = declares === null ? null : /^([A-Za-z_]\w*)(?=[ \t]|$)/u.exec(rest);
    const name = assigned?.[1] ?? named?.[1];
    if (name === undefined) return undefined;
    const end = shellWordEnd(rest, true, state);
    if (end === undefined) return undefined;
    names.push(name);
    rest = rest.slice(end).trimStart();
  }
  return names.length > 0 ? names : undefined;
}

function consumeLeadingPrefixCommand(
  cursor: string,
  allowUnquotedExpansions: boolean,
  state: ShellScanState,
): string | undefined {
  const simple = GROUP_OR_KEYWORD_PREFIX_RE.exec(cursor);
  if (simple !== null) return trimLeadingHorizontalSpace(cursor.slice(simple[0].length));

  if (ENV_ASSIGNMENT_NAME_RE.test(cursor)) {
    return consumeShellWord(cursor, allowUnquotedExpansions, state);
  }

  const head = (
    allowUnquotedExpansions ? PREFIX_COMMAND_HEAD_LOOSE_RE : PREFIX_COMMAND_HEAD_STRICT_RE
  ).exec(cursor);
  if (head === null) return undefined;
  const cmd = head[1]!;
  let rest = trimLeadingHorizontalSpace(cursor.slice(head[0].length));

  if (cmd === "time") {
    if (/^-p(?=[ \t])/u.test(rest)) rest = trimLeadingHorizontalSpace(rest.slice(2));
    if (/^--(?=[ \t])/u.test(rest)) rest = trimLeadingHorizontalSpace(rest.slice(2));
    return rest;
  }
  if (cmd === "command") {
    while (rest.length > 0) {
      if (/^-p(?=[ \t])/u.test(rest)) {
        rest = trimLeadingHorizontalSpace(rest.slice(2));
        continue;
      }
      if (/^--(?=[ \t])/u.test(rest)) {
        rest = trimLeadingHorizontalSpace(rest.slice(2));
        break;
      }
      if (/^-/u.test(rest)) return undefined;
      break;
    }
    return rest;
  }
  if (cmd === "exec") {
    while (rest.length > 0) {
      if (/^-[cl]+(?=[ \t])/u.test(rest)) {
        rest = rest.replace(/^\S+[ \t]+/u, "");
        continue;
      }
      if (/^-a(?=[ \t])/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+[ \t]+/u, "");
        const afterArg = consumeShellWord(afterFlag, allowUnquotedExpansions, state);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (/^-a\S+(?=[ \t])/u.test(rest)) {
        const afterWord = consumeShellWord(rest, allowUnquotedExpansions, state);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      if (/^--(?=[ \t])/u.test(rest)) {
        rest = trimLeadingHorizontalSpace(rest.slice(2));
        break;
      }
      break;
    }
    return rest;
  }
  if (cmd === "env") {
    while (rest.length > 0) {
      if (/^-(?:i|0|-ignore-environment)(?=[ \t])/u.test(rest)) {
        rest = rest.replace(/^\S+[ \t]+/u, "");
        continue;
      }
      if (/^(?:-u|--unset|-C|--chdir)(?=[ \t])/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+[ \t]+/u, "");
        const afterArg = consumeShellWord(afterFlag, allowUnquotedExpansions, state);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (
        /^(?:-u\S+|--unset=\S+|-C\S+|--chdir=\S+)(?=[ \t])/u.test(rest) ||
        ENV_ASSIGNMENT_NAME_RE.test(rest)
      ) {
        const afterWord = consumeShellWord(rest, allowUnquotedExpansions, state);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      if (/^--(?=[ \t])/u.test(rest)) {
        rest = trimLeadingHorizontalSpace(rest.slice(2));
        break;
      }
      break;
    }
    return rest;
  }
  if (cmd === "sudo") {
    while (rest.length > 0) {
      if (/^(?:-[EHn]+|--non-interactive|--preserve-env|--set-home)(?=[ \t])/u.test(rest)) {
        rest = rest.replace(/^\S+[ \t]+/u, "");
        continue;
      }
      if (/^(?:-u|-g|--user|--group)(?=[ \t])/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+[ \t]+/u, "");
        const afterArg = consumeShellWord(afterFlag, allowUnquotedExpansions, state);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (/^(?:-(?:u|g)\S+|--(?:user|group)=\S+)(?=[ \t])/u.test(rest)) {
        const afterWord = consumeShellWord(rest, allowUnquotedExpansions, state);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      if (/^--(?=[ \t])/u.test(rest)) {
        rest = trimLeadingHorizontalSpace(rest.slice(2));
        break;
      }
      break;
    }
    return rest;
  }
  if (cmd === "nice") {
    if (/^(?:-n|--adjustment)(?=[ \t])/u.test(rest)) {
      const afterFlag = rest.replace(/^\S+[ \t]+/u, "");
      const afterArg = consumeShellWord(afterFlag, allowUnquotedExpansions, state);
      if (afterArg === undefined) return undefined;
      rest = afterArg;
    } else if (/^(?:-n\S+|-\d+|--adjustment=\S+)(?=[ \t])/u.test(rest)) {
      const afterWord = consumeShellWord(rest, allowUnquotedExpansions, state);
      if (afterWord === undefined) return undefined;
      rest = afterWord;
    }
    if (/^--(?=[ \t])/u.test(rest)) rest = trimLeadingHorizontalSpace(rest.slice(2));
    return rest;
  }
  if (cmd === "timeout") {
    while (rest.length > 0) {
      if (/^(?:--foreground|--preserve-status|-v|--verbose)(?=[ \t])/u.test(rest)) {
        rest = rest.replace(/^\S+[ \t]+/u, "");
        continue;
      }
      if (/^(?:-s|--signal|-k|--kill-after)(?=[ \t])/u.test(rest)) {
        const afterFlag = rest.replace(/^\S+[ \t]+/u, "");
        const afterArg = consumeShellWord(afterFlag, allowUnquotedExpansions, state);
        if (afterArg === undefined) return undefined;
        rest = afterArg;
        continue;
      }
      if (/^(?:-(?:s|k)\S+|--signal=\S+|--kill-after=\S+)(?=[ \t])/u.test(rest)) {
        const afterWord = consumeShellWord(rest, allowUnquotedExpansions, state);
        if (afterWord === undefined) return undefined;
        rest = afterWord;
        continue;
      }
      if (/^--(?=[ \t])/u.test(rest)) {
        rest = trimLeadingHorizontalSpace(rest.slice(2));
        break;
      }
      break;
    }
    // Consume the required duration operand.
    return consumeShellWord(rest, allowUnquotedExpansions, state);
  }
  return undefined;
}

/**
 * Strips leading POSIX command prefixes (env assignments, `env`, `timeout`, `sudo`, `nice`,
 * `time`, `exec`, `command`, `nohup`, and shell keywords/group openers) in linear time.
 */
export function stripLeadingShellCommandPrefixes(
  input: string,
  options?: { readonly allowUnquotedExpansions?: boolean; readonly work?: ShellScanWork },
): string {
  const allowUnquotedExpansions = options?.allowUnquotedExpansions === true;
  const state = createShellScanState(input, options?.work);
  let cursor = input.trimStart();
  while (cursor.length > 0) {
    const next = consumeLeadingPrefixCommand(cursor, allowUnquotedExpansions, state);
    if (next === undefined || next.length >= cursor.length) break;
    cursor = next;
  }
  return cursor;
}

function stripShellWrapperPrefix(
  input: string,
  allowUnquotedExpansions: boolean,
): string | undefined {
  let cursor = input.trimStart();
  const binary = (
    allowUnquotedExpansions ? SHELL_BINARY_PREFIX_LOOSE_RE : SHELL_BINARY_PREFIX_STRICT_RE
  ).exec(cursor);
  if (binary === null) return undefined;
  cursor = trimLeadingHorizontalSpace(cursor.slice(binary[0].length));
  let sawCommandFlag = false;
  while (cursor.length > 0) {
    if (/^--(?=[ \t])/u.test(cursor)) {
      cursor = trimLeadingHorizontalSpace(cursor.slice(2));
      return sawCommandFlag && cursor.length > 0 ? cursor : undefined;
    }
    const longFlag = LONG_SHELL_FLAG_RE.exec(cursor);
    if (longFlag !== null) {
      cursor = trimLeadingHorizontalSpace(cursor.slice(longFlag[0].length));
      continue;
    }
    const shortFlag = SHORT_SHELL_FLAG_RE.exec(cursor);
    if (shortFlag !== null) {
      const letters = shortFlag[1]!;
      cursor = trimLeadingHorizontalSpace(cursor.slice(shortFlag[0].length));
      if (letters.includes("o")) {
        if (letters.includes("c")) return undefined;
        const optionName = /^\S+(?=[ \t])/u.exec(cursor);
        if (optionName === null) return undefined;
        cursor = trimLeadingHorizontalSpace(cursor.slice(optionName[0].length));
        continue;
      }
      if (letters.includes("c")) {
        sawCommandFlag = true;
      }
      continue;
    }
    break;
  }
  if (!sawCommandFlag || cursor.length === 0) return undefined;
  if (/^(?:--?|-[a-zA-Z]+)$/u.test(cursor.trim())) return undefined;
  return cursor;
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
    readonly allowUnquotedExpansions?: boolean;
    readonly work?: ShellScanWork;
  },
): UnwrappedShellWrapper | undefined {
  const allowUnquotedExpansions = options?.allowUnquotedExpansions === true;
  const rawRest = stripShellWrapperPrefix(input, allowUnquotedExpansions);
  if (rawRest === undefined) return undefined;
  const rest = trimLeadingHorizontalSpace(rawRest);
  if (rest.trim() === "") return undefined;
  const scanState = createShellScanState(rest, options?.work);
  const allowOuterSubst =
    options?.allowOuterCommandSubstitution === true || allowUnquotedExpansions;
  let out = "";
  let quote: '"' | "'" | null = null;
  let consumedWord = false;
  let index = 0;
  for (; index < rest.length; index += 1) {
    scanState.work.steps += 1;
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
      if (allowOuterSubst) {
        if (char === "$" && rest[index + 1] === "(") {
          const end = scanBalancedShellGroup(rest, index + 2, "(", ")", 0, scanState);
          if (end !== undefined) {
            out += rest.slice(index, end + 1);
            index = end;
            continue;
          }
        }
        if (char === "$" && rest[index + 1] === "{") {
          const end = scanBalancedShellGroup(rest, index + 2, "{", "}", 0, scanState);
          if (end !== undefined) {
            out += rest.slice(index, end + 1);
            index = end;
            continue;
          }
        }
        if (char === "`") {
          const end = scanShellBacktickEnd(rest, index, scanState);
          if (end !== undefined) {
            out += rest.slice(index, end + 1);
            index = end;
            continue;
          }
        }
      }
      if (char === "\\") {
        const next = rest[index + 1];
        if (next === undefined) return undefined;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
          index += 1;
        } else if (next === "\n") {
          index += 1;
        } else if (next === "\r" && rest[index + 2] === "\n") {
          index += 2;
        } else {
          out += `\\${next}`;
          index += 1;
        }
        continue;
      }
      out += char;
      continue;
    }
    if (allowUnquotedExpansions && char === "$" && rest[index + 1] === "'") {
      const end = scanAnsiCQuotedEnd(rest, index, scanState);
      if (end !== undefined) {
        out += decodeAnsiCEscapes(rest.slice(index + 2, end));
        consumedWord = true;
        index = end;
        continue;
      }
    }
    if (char === "'" || char === '"') {
      quote = char;
      consumedWord = true;
      continue;
    }
    if (char === "\\") {
      const next = rest[index + 1];
      if (next === undefined) return undefined;
      if (next === "\r" && rest[index + 2] === "\n") {
        index += 2;
        continue;
      }
      if (next !== "\n") {
        out += next;
        consumedWord = true;
      }
      index += 1;
      continue;
    }
    if (allowUnquotedExpansions) {
      if (char === "$" && rest[index + 1] === "(") {
        const end = scanBalancedShellGroup(rest, index + 2, "(", ")", 0, scanState);
        if (end !== undefined) {
          out += rest.slice(index, end + 1);
          consumedWord = true;
          index = end;
          continue;
        }
      }
      if (char === "$" && rest[index + 1] === "{") {
        const end = scanBalancedShellGroup(rest, index + 2, "{", "}", 0, scanState);
        if (end !== undefined) {
          out += rest.slice(index, end + 1);
          consumedWord = true;
          index = end;
          continue;
        }
      }
      if (char === "`") {
        const end = scanShellBacktickEnd(rest, index, scanState);
        if (end !== undefined) {
          out += rest.slice(index, end + 1);
          consumedWord = true;
          index = end;
          continue;
        }
      }
    }
    if (/[\s;&|<>()]/u.test(char)) {
      if (!consumedWord) return undefined;
      break;
    }
    if (/[$`*?[\]{}~#]/u.test(char)) {
      if (!allowUnquotedExpansions || (char === "#" && !consumedWord)) return undefined;
      out += char;
      consumedWord = true;
      continue;
    }
    out += char;
    consumedWord = true;
  }
  if (quote !== null || !consumedWord) return undefined;
  const rawTrailing = rest.slice(index);
  const trailing =
    rawTrailing.trim() === ""
      ? ""
      : trimLeadingHorizontalSpace(rawTrailing).replace(/[ \t]+$/u, "");
  return { script: out, trailing };
}

/**
 * Unwraps a single-argument POSIX shell wrapper such as Codex's `/bin/zsh -lc "<script>"` (including
 * non-FHS shell paths such as Nix or Linuxbrew) when the script argument is one self-contained word
 * with no trailing shell tokens.
 */
export function unwrapShellWrapperScript(
  input: string,
  options?: {
    readonly allowOuterCommandSubstitution?: boolean;
    readonly allowUnquotedExpansions?: boolean;
  },
): string {
  const parsed = parseShellWrapperScript(input, options);
  return parsed !== undefined && parsed.trailing === "" ? parsed.script : input;
}
