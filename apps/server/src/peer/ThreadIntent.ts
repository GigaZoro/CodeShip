import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isNonImplementationTag } from "@t3tools/contracts/repoCap";

// A package-runner prefix (`pnpm exec`, `npx`) still runs the same check; missing it let the
// settle gate skip a passing `pnpm exec vp test` and judge an older failed run instead.
const CHECK_OR_TEST_COMMAND_PATTERN =
  /^(?:\w+=\S+\s+)*(?:timeout\s+\d+[smh]?\s+)?(?:(?:pnpm|npm|yarn|bun)\s+exec\s+|(?:npx|bunx|pnpm)\s+)?(?:vp\s+(?:run\s+(?:--filter(?:=|\s+)\S+\s+)?)?(?:(?:build|test|typecheck)(?::\S+)?|check(?::changed)?)|node\s+(?:--test|(?:\S*\/)?check-changed\.ts)|vitest|(?:pnpm|dotnet)\s+test)(?=\s|$)/i;

export function isCheckOrTestCommand(command: string): boolean {
  return someShellStep(command, (tokens) =>
    CHECK_OR_TEST_COMMAND_PATTERN.test(
      tokens.map((token) => unquoteWord(token).replace(/\s/g, "\0")).join(" "),
    ),
  );
}

// Keep quoted and escaped separators inside their word. A command in a printf argument or a
// comment does not open a new command position.
const SHELL_WORD = String.raw`(?:\\(?:\r?\n|[\s\S])|\$\$|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s"'\\;&|()<>])+`;
const SHELL_TOKEN = new RegExp(
  String.raw`#[^\r\n]*|(?:[<>]&?|&[<>])|[;&|()\r\n]|${SHELL_WORD}`,
  "g",
);
const SHELL_QUOTING = /\\(\r?\n|[\s\S])|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g;
const SHELL_SEPARATOR = /^[;&|()\r\n]$/;

function unquoteWord(token: string): string {
  return token.replace(SHELL_QUOTING, (_, escape?: string, single?: string, double?: string) =>
    escape === "\n" || escape === "\r\n"
      ? ""
      : (escape ?? single ?? double?.replace(/\\\r?\n|\\([$`"\\])/g, "$1") ?? ""),
  );
}

function someShellStep(
  command: string,
  matches: (tokens: ReadonlyArray<string>) => boolean,
): boolean {
  let tokens: Array<string> = [];
  for (const [token] of command.matchAll(SHELL_TOKEN)) {
    if (SHELL_SEPARATOR.test(token)) {
      if (tokens.length > 0 && matches(tokens)) return true;
      tokens = [];
    } else if (!token.startsWith("#") && !/^(?:\\\r?\n)+$/.test(token)) {
      tokens.push(token);
    }
  }
  return tokens.length > 0 && matches(tokens);
}

const PROTECTED_STEMS = ["landing-turn", "upstream-sync", "check-changed", "check:changed"];
const PROTECTED_NAME = /landing-turn|upstream-sync|check-changed|check:changed(?![\w:-])/i;
const LAND_COMMAND_PATTERN =
  /(?<![\w.:-])landing-turn\.cjs\s+(?:land|land-rebased|push)(?=[\s;&|)`]|$)/i;
const FILE_READERS = /^(?:cat|head|tail|grep|wc|ls|diff|get-content)$/i;
const TEST_FILE = /(?:^|[/\\])[^/\\]+\.test\.[a-z\d]+$/i;

function isFileReadOrFocusedTest(tokens: ReadonlyArray<string>): boolean {
  if (
    tokens.some(
      (token) =>
        /^&?[<>]/.test(token) ||
        /[$`]|%[^%]+%/.test(
          token.replace(SHELL_QUOTING, (raw, _escape, single?: string) =>
            single === undefined ? raw : "",
          ),
        ),
    )
  )
    return false;
  const [program, ...args] = tokens.map(unquoteWord);
  const executable = program?.toLowerCase();
  if (FILE_READERS.test(executable ?? "")) return true;
  const files =
    executable === "node" && args[0] === "--test"
      ? args.slice(1)
      : executable === "vp" && args[0] === "test"
        ? args.slice(args[1] === "run" ? 2 : 1)
        : executable === "vitest"
          ? args.slice(args[0] === "run" ? 1 : 0)
          : [];
  return files.length > 0 && files.every((file) => !file.startsWith("-") && TEST_FILE.test(file));
}

function matchesUnquotedStep(
  tokens: ReadonlyArray<string>,
  matches: (text: string) => boolean,
): boolean {
  const text = tokens.join(" ").replace(/['"`]/g, "");
  return matches(text) || matches(text.replaceAll("\\", ""));
}

function someUnquotedStep(command: string, matches: (text: string) => boolean): boolean {
  return someShellStep(command, (tokens) => matchesUnquotedStep(tokens, matches));
}

function maskExpansions(command: string): string {
  const fragments: Array<string> = [];
  const closing: Array<string> = [];
  let start = 0;
  let consumed = 0;
  for (const { 0: token, index } of command.matchAll(
    /\$[({]|\$(?:[a-z_]\w*|[\d?@*#$!-])|[(){}]|`(?:\\[\s\S]|[^`\\])*`/gi,
  )) {
    if (closing.length === 0) {
      if (!token.startsWith("$") && !token.startsWith("`")) continue;
      start = index;
      if (token === "$(" || token === "${") {
        closing.push(token === "$(" ? ")" : "}");
        continue;
      }
    } else {
      if (token.endsWith("(") || token.endsWith("{")) {
        closing.push(token.endsWith("(") ? ")" : "}");
        continue;
      }
      if (token !== closing.at(-1)) continue;
      closing.pop();
      if (closing.length > 0) continue;
    }
    fragments.push(command.slice(consumed, start), "*");
    consumed = index + token.length;
  }
  fragments.push(command.slice(consumed));
  return fragments.join("");
}

function bracketIncludes(part: string, character: string): boolean {
  const negated = part[1] === "!" || part[1] === "^";
  const end = part.length - 1;
  let index = negated ? 2 : 1;
  while (index < end) {
    if (part[index + 1] === "-" && index + 2 < end) {
      if (part[index]! <= character && character <= part[index + 2]!) return !negated;
      index += 3;
    } else {
      if (part[index] === character) return !negated;
      index += 1;
    }
  }
  return negated;
}

function couldSpellStem(parts: ReadonlyArray<string>, stem: string): boolean {
  // The target length bounds the state space even for a word with many adjacent wildcards.
  const reachable = Array.from({ length: stem.length + 1 }, (_, index) => index === 0);
  for (const part of parts) {
    if (part === "*") {
      const first = reachable.indexOf(true);
      if (first === -1) return false;
      reachable.fill(true, first);
    } else {
      const bracket = part.startsWith("[") && part.length > 1;
      for (let index = stem.length; index > 0; index -= 1) {
        const character = stem[index - 1]!;
        reachable[index] =
          reachable[index - 1]! &&
          (part === "?" || part === character || (bracket && bracketIncludes(part, character)));
      }
      reachable[0] = false;
    }
  }
  return reachable[stem.length]!;
}

function hasAmbiguousProtectedStem(text: string): boolean {
  return text
    .toLowerCase()
    .split(/[\s/\\=;&|(){}]+/)
    .some((word) => {
      if (!/[*?[]/.test(word)) return false;
      const parts: ReadonlyArray<string> = word.match(/\[[^[\]]+\]|./g) ?? [];
      const extension = parts.indexOf(".");
      const stemParts = extension === -1 ? parts : parts.slice(0, extension);
      // An extension or a generic wildcard alone does not identify a protected stem.
      return (
        stemParts.some((part) => /^(?:[a-z]|\[[a-z]\])$/.test(part)) &&
        PROTECTED_STEMS.some((stem) => couldSpellStem(stemParts, stem))
      );
    });
}

function hasNonReaderStep(command: string): boolean {
  // A reader can send a protected name or script to another step, so every step must qualify.
  return someShellStep(command, (tokens) => !isFileReadOrFocusedTest(tokens));
}

/** Admission recognizes protected names even when a wrapper controls how the command runs. */
export function isLandingOrCheckCommand(command: string): boolean {
  return (
    (someUnquotedStep(
      command,
      (text) => PROTECTED_NAME.test(text) || hasAmbiguousProtectedStem(text),
    ) ||
      (/[$`]/.test(command) &&
        someUnquotedStep(maskExpansions(command), hasAmbiguousProtectedStem))) &&
    hasNonReaderStep(command)
  );
}

/** Landing attribution needs a push subcommand in a step the admission guard would protect. */
export function isLandCommand(command: string): boolean {
  return someShellStep(
    command,
    (tokens) =>
      !isFileReadOrFocusedTest(tokens) &&
      matchesUnquotedStep(tokens, (text) => LAND_COMMAND_PATTERN.test(text)),
  );
}

function isLandingOrCheckStep(words: ReadonlyArray<string>, landingOnly = false): boolean {
  let index = 0;
  while (/^\w+=/.test(words[index] ?? "")) index += 1;
  if (words[index] === "timeout" && /^\d+[smh]?$/.test(words[index + 1] ?? "")) index += 2;
  if (/^(?:pnpm|npm|yarn|bun)$/.test(words[index] ?? "") && words[index + 1] === "exec") {
    index += 2;
  } else if (
    /^(?:npx|bunx)$/.test(words[index] ?? "") ||
    (words[index] === "pnpm" && /^(?:vp|node(?:\.exe)?)$/.test(words[index + 1] ?? ""))
  ) {
    index += 1;
  }
  const executable = words[index];
  if (/^(?:vp|pnpm|npm|yarn|bun)$/.test(executable ?? "")) {
    index += 1;
    if (words[index] === "run") {
      index += 1;
      if (executable === "vp") {
        if (words[index] === "--filter") index += 2;
        else if (words[index]?.startsWith("--filter=")) index += 1;
      }
    }
    return !landingOnly && words[index] === "check:changed";
  }
  if (executable !== "node" && executable !== "node.exe") return false;
  index += 1;
  while (true) {
    const option = words[index];
    if (/^(?:-r|--require|--import)$/.test(option ?? "")) index += 2;
    else if (
      /^(?:--enable-source-maps|--max-old-space-size=\d+|--(?:require|import)=.+)$/.test(
        option ?? "",
      )
    )
      index += 1;
    else break;
  }
  if (words[index] === "--") index += 1;
  const script = words[index]?.split(/[/\\]/).at(-1);
  if (landingOnly) {
    return script === "landing-turn.cjs" && /^(?:land|land-rebased)$/.test(words[index + 1] ?? "");
  }
  return (
    script === "check-changed.ts" ||
    script === "upstream-sync.ts" ||
    (script === "landing-turn.cjs" && /^[a-z][\w-]*$/.test(words[index + 1] ?? ""))
  );
}

export function isLandingOrCheckRun(command: string): boolean {
  return someShellStep(command, (tokens) => isLandingOrCheckStep(tokens.map(unquoteWord)));
}

/** Only these two CLI commands write their own terminal landing receipt. */
export function isLandingRun(command: string): boolean {
  return someShellStep(command, (tokens) => isLandingOrCheckStep(tokens.map(unquoteWord), true));
}

/** The git subcommands that write history; the settle gate's history queries select by them. */
export const GIT_HISTORY_WRITES = ["commit", "cherry-pick", "revert", "push"] as const;
const GIT_HISTORY_WRITE = new Set<string>(GIT_HISTORY_WRITES);
// Git's global options that take the next word as their value.
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
// Words that start a step and run the rest of it, each with its options that take a value.
const COMMAND_PREFIXES = new Map<string, ReadonlySet<string>>([
  ["builtin", new Set()],
  ["command", new Set()],
  ["exec", new Set(["-a"])],
  ["env", new Set(["-u", "-C", "--unset", "--chdir"])],
  ["ionice", new Set(["-c", "-n", "-p", "-P", "-u"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["nohup", new Set()],
  ["stdbuf", new Set(["-i", "-o", "-e"])],
  ["sudo", new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "-T"])],
  ["time", new Set(["-f", "-o", "--format", "--output"])],
  ["timeout", new Set(["-s", "-k", "--signal", "--kill-after"])],
  ["xargs", new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"])],
]);
const SHELL_KEYWORDS = new Set(["!", "{", "do", "then", "else", "elif", "if", "while", "until"]);
const POSIX_SHELL = /^(?:ba|z|da|k)?sh$/;
// A POSIX shell's options that take the next word: `-o name` and `-O shopt`, also in a cluster
// (`-euo`).
const SHELL_VALUE_OPTION = /^(?:[-+][a-z]*o[a-z]*|--rcfile|--init-file)$/i;
const POWERSHELL = /^(?:pwsh|powershell)(?:\.exe)?$/i;
const WINDOWS_CMD = /^cmd(?:\.exe)?$/i;
const GIT = /^git(?:\.exe)?$/i;
// `"$GIT" push`: a variable in the command position may hold git.
const EXPANDED_COMMAND = /^\$(?:\w+|\{\w+\})$/;
const basename = (word: string) => word.split(/[/\\]/).at(-1) ?? "";

// A script nests in a shell this many times before the check counts it as a write.
const SHELL_SCRIPT_DEPTH_MAX = 3;

/** The script a step hands a shell or `eval`, or undefined when it hands none. */
function scriptOf(executable: string, args: ReadonlyArray<string>): string | undefined {
  if (executable === "eval") return args.join(" ");
  const scriptAfter = (flag: RegExp) => {
    const at = args.findIndex((arg) => flag.test(arg));
    return at === -1 ? undefined : args.slice(at + 1).join(" ");
  };
  if (POWERSHELL.test(executable)) return scriptAfter(/^-c(?:ommand)?$/i);
  if (WINDOWS_CMD.test(executable)) return scriptAfter(/^\/[ck]$/i);
  if (!POSIX_SHELL.test(executable)) return undefined;
  let index = 0;
  let runsScript = false;
  for (
    let option = args[index];
    option !== undefined && /^[-+]/.test(option);
    option = args[index]
  ) {
    index += 1;
    if (option === "--") break;
    runsScript ||= /^-[a-z]*c[a-z]*$/.test(option);
    if (SHELL_VALUE_OPTION.test(option)) index += 1;
  }
  return runsScript ? args[index] : undefined;
}

function isGitWriteStep(words: ReadonlyArray<string>, depth: number): boolean {
  let index = 0;
  for (let word = words[index]; word !== undefined; word = words[index]) {
    if (SHELL_KEYWORDS.has(word) || /^\w+=/.test(word)) {
      index += 1;
      continue;
    }
    const prefix = basename(word);
    const valueOptions = COMMAND_PREFIXES.get(prefix);
    if (valueOptions === undefined) break;
    index += 1;
    for (let option = words[index]; option?.startsWith("-"); option = words[index]) {
      index += valueOptions.has(option) ? 2 : 1;
      if (option === "--") break;
    }
    // timeout's first operand is how long it waits, not the command it runs.
    if (prefix === "timeout") index += 1;
  }
  const executable = basename(words[index] ?? "");
  const script = scriptOf(executable, words.slice(index + 1));
  if (script !== undefined) return depth >= SHELL_SCRIPT_DEPTH_MAX || gitWriteIn(script, depth + 1);
  if (!GIT.test(executable) && !EXPANDED_COMMAND.test(executable)) return false;
  index += 1;
  for (let option = words[index]; option?.startsWith("-"); option = words[index])
    index += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
  return GIT_HISTORY_WRITE.has(words[index] ?? "");
}

function gitWriteIn(command: string, depth: number): boolean {
  const scripts = nestedScripts(command);
  return (
    scripts === undefined ||
    someShellStep(scripts.outer, (tokens) => isGitWriteStep(tokens.map(unquoteWord), depth)) ||
    scripts.bodies.some((body) => depth >= SHELL_SCRIPT_DEPTH_MAX || gitWriteIn(body, depth + 1))
  );
}

const CASE_KEYWORD = /(?:case|esac)(?![^\s;&|()])/y;
const ESAC_WORD = /(?<![^\s;&|()])esac(?![^\s;&|()])/g;
// A word after these still starts a command; `time` times the pipeline after it.
const COMMAND_KEYWORDS = new Set([...SHELL_KEYWORDS, "time"]);
// In a backtick a `\` quotes `$`, a backtick or `\`, and `"` too inside double quotes.
const BACKTICK_ESCAPE = /\\([$`\\])/g;
const QUOTED_BACKTICK_ESCAPE = /\\([$`\\"])/g;
// What follows a heredoc's `<<`: a `-` that strips leading tabs, then its delimiter word.
const HEREDOC_WORD = new RegExp(String.raw`(-?)[ \t]*(${SHELL_WORD})`, "y");

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  // An unquoted delimiter leaves the text's substitutions to run, as in double quotes.
  readonly expands: boolean;
}

/**
 * The command with each substitution cut to `$_` and each heredoc's text cut out, so their quotes
 * cannot pair with quotes around them, and the bodies of those, which run or may feed a shell;
 * undefined when substitutions nest deeper than the check reads. Comments and single quotes run
 * nothing.
 */
function nestedScripts(command: string): { outer: string; bodies: Array<string> } | undefined {
  const bodies: Array<string> = [];
  let outer = "";
  let outerFrom = 0;
  let lastEsac: number | undefined;
  let tooDeep = false;

  // Heredoc text leaves the outer command before its substitutions are read, so they cut nothing.
  const cut = (from: number, to: number, into: string) => {
    if (from < outerFrom) return;
    outer += command.slice(outerFrom, from) + into;
    outerFrom = to;
  };

  // A backtick substitution from its backtick at `open`; returns its closing backtick.
  const backtick = (open: number, nesting: number, escape: RegExp): number => {
    let end = open + 1;
    while (end < command.length && command[end] !== "`") end += command[end] === "\\" ? 2 : 1;
    end = Math.min(end, command.length);
    if (nesting === 0) {
      bodies.push(command.slice(open + 1, end).replace(escape, "$1"));
      cut(open, end + 1, "$_");
    }
    return end;
  };

  // A `$(…)` substitution from its `$` at `open`; returns its closing `)`.
  const substitution = (open: number, nesting: number): number => {
    if (nesting >= SHELL_SCRIPT_DEPTH_MAX) {
      tooDeep = true;
      return command.length;
    }
    const end = textEnd(open + 2, nesting + 1);
    if (nesting === 0) {
      bodies.push(command.slice(open + 2, end));
      cut(open, end + 1, "$_");
    }
    return end;
  };

  // The text of the heredocs a line opened, after its newline at `newline`; returns the newline
  // after their last delimiter line, or the end.
  const heredocText = (newline: number, nesting: number, heredocs: ReadonlyArray<Heredoc>) => {
    const texts: Array<{ start: number; end: number; expands: boolean }> = [];
    let next = newline + 1;
    for (const heredoc of heredocs) {
      const body = heredocBody(command, next, heredoc);
      texts.push({ start: next, end: body.end, expands: heredoc.expands });
      next = body.next;
    }
    const end = Math.min(next - 1, command.length);
    if (nesting > 0) return end;
    cut(newline + 1, end, "");
    for (const text of texts) {
      bodies.push(command.slice(text.start, text.end));
      if (text.expands) expansionsEnd(text.start, text.end, 0);
    }
    return end;
  };

  // Where text from `start` ends: at the `)` that closes its `$(` when `nesting` > 0, else at the
  // end. A `)` at the depth where a `case` opened ends a pattern while an `esac` may follow. An
  // unclosed `'` is one character, as `SHELL_TOKEN` reads it.
  const textEnd = (start: number, nesting: number): number => {
    let open = 0;
    const caseOpens: Array<number> = [];
    let patternEnd = -1;
    let afterSubstitution = -1;
    const heredocs: Array<Heredoc> = [];
    for (let index = start; index < command.length; index += 1) {
      const char = command[index];
      const next = command[index + 1];
      if (char === "\\") index += 1;
      else if (char === "'") index = Math.max(index, command.indexOf("'", index + 1));
      else if (char === '"') index = expansionsEnd(index + 1, command.length, nesting, '"');
      else if (char === "`") index = backtick(index, nesting, BACKTICK_ESCAPE);
      else if (char === "$" && next === "$") index += 1;
      else if (char === "$" && next === "'") index = ansiQuotedEnd(command, index + 2);
      else if (char === "$" && next === "(") {
        index = substitution(index, nesting);
        afterSubstitution = index + 1;
      } else if (
        char === "#" &&
        index !== afterSubstitution &&
        /^$|[\s;&|()<>]/.test(command[index - 1] ?? "")
      ) {
        const lineEnd = command.indexOf("\n", index);
        if (lineEnd === -1) break;
        index = lineEnd - 1;
      } else if (char === "<" && next === "<") {
        index = heredocAt(command, index + 2, heredocs) - 1;
      } else if (char === "\n" && heredocs.length > 0) {
        index = heredocText(index, nesting, heredocs.splice(0)) - 1;
      } else if (nesting === 0) continue;
      else if (char === "(") open += 1;
      else if (char === ")") {
        if (caseOpens.at(-1) === open && index < (lastEsac ??= lastEsacIn(command)))
          patternEnd = index;
        else if (open === 0) return index;
        else open -= 1;
      } else if ((char === "c" || char === "e") && /^$|[\s;&|()]/.test(command[index - 1] ?? "")) {
        CASE_KEYWORD.lastIndex = index;
        const word = CASE_KEYWORD.exec(command)?.[0];
        if (word === undefined || !startsCommand(command, start, index, patternEnd)) continue;
        if (word === "case") caseOpens.push(open);
        else caseOpens.pop();
        index += word.length - 1;
      }
    }
    return command.length;
  };

  // Where text from `start` that runs only its substitutions ends: at `closer`, as a `"` closes
  // double-quoted text, or at `end`, as heredoc text ends.
  const expansionsEnd = (start: number, end: number, nesting: number, closer?: string): number => {
    for (let index = start; index < end; index += 1) {
      const char = command[index];
      if (char === "\\") index += 1;
      else if (char === closer) return index;
      else if (char === "`") index = backtick(index, nesting, QUOTED_BACKTICK_ESCAPE);
      else if (char === "$" && command[index + 1] === "(") index = substitution(index, nesting);
    }
    return end;
  };

  textEnd(0, 0);
  return tooDeep ? undefined : { outer: outer + command.slice(outerFrom), bodies };
}

/** Whether the word at `index` starts a command, after a separator, a pattern or a keyword. */
function startsCommand(command: string, start: number, index: number, patternEnd: number) {
  for (let wordStart = index; ;) {
    let at = wordStart - 1;
    while (at >= start && (command[at] === " " || command[at] === "\t")) at -= 1;
    if (at < start) return true;
    if (command[at] === ")") return at === patternEnd;
    if (/[;&|(\n]/.test(command[at] ?? "")) return true;
    wordStart = at;
    while (wordStart > start && !/[\s;&|()]/.test(command[wordStart - 1] ?? "")) wordStart -= 1;
    if (!COMMAND_KEYWORDS.has(command.slice(wordStart, at + 1))) return false;
  }
}

/**
 * Notes the heredoc whose `<<` ends before `start`; returns where its delimiter word ends. A word
 * cannot start with `<`, so a here-string's `<<<` notes none.
 */
function heredocAt(command: string, start: number, heredocs: Array<Heredoc>): number {
  HEREDOC_WORD.lastIndex = start;
  const match = HEREDOC_WORD.exec(command);
  if (match === null) return start;
  const word = match[2] ?? "";
  heredocs.push({
    delimiter: unquoteWord(word),
    stripTabs: match[1] === "-",
    expands: !/['"\\]/.test(word),
  });
  return start + match[0].length;
}

/** A heredoc's body from `start`: where it ends, and where the line after its delimiter starts. */
function heredocBody(command: string, start: number, { delimiter, stripTabs }: Heredoc) {
  for (let lineStart = start; lineStart < command.length;) {
    const newline = command.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? command.length : newline;
    const line = command.slice(lineStart, lineEnd);
    if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) {
      return { end: lineStart, next: lineEnd + 1 };
    }
    lineStart = lineEnd + 1;
  }
  return { end: command.length, next: command.length + 1 };
}

function lastEsacIn(command: string): number {
  let last = -1;
  for (const match of command.matchAll(ESAC_WORD)) last = match.index;
  return last;
}

/** Where `$'…'` text from `start` ends, at its closing `'`, or at its `'` when it is unclosed. */
function ansiQuotedEnd(command: string, start: number): number {
  for (let index = start; index < command.length; index += 1) {
    if (command[index] === "\\") index += 1;
    else if (command[index] === "'") return index;
  }
  return start - 1;
}

/**
 * Whether a step of the command runs git commit, cherry-pick, revert or push, also inside a script
 * it hands a shell, as Codex runs every command. Only the word git reads as its subcommand counts:
 * `git rev-parse HEAD > checked-commit.txt` writes nothing. A heredoc's text reads as a script of
 * its own, since a shell may run it.
 */
export function runsGitWrite(command: string): boolean {
  return gitWriteIn(command, 0);
}

/** A thread that holds no repository slot, so it may not land or run check:changed either. */
export function isNonImplementationThread(
  thread: Pick<OrchestrationV2AppThread, "interactionMode" | "reviewAssignment" | "tags">,
): boolean {
  if (thread.interactionMode === "plan") return true;
  if (thread.reviewAssignment !== undefined) return true;
  return thread.tags?.some(isNonImplementationTag) === true;
}
