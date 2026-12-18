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
const basename = (word: string) => word.split(/[/\\]/).at(-1) ?? "";

// A script nests in a shell this many times before the check counts it as a write.
const SHELL_SCRIPT_DEPTH_MAX = 3;
// Quotes and `${…}` nest in each other this many times before the check counts it as a write.
const QUOTE_NESTING_MAX = 32;
// What a word holds in place of an expansion, whose value the check cannot know.
const EXPANSION = "\0";
const REDIRECTION_OPERATOR = /&>>?|>>|>&|>\||<&|<>|<<<|[<>]/y;
// The operators that send a step's output to a file, unless they name another descriptor.
const OUTPUT_REDIRECTION = new Set([">", ">>", ">|", "&>", "&>>"]);
// Interpreters of another language, which read heredoc text as their own code.
const OTHER_LANGUAGE = /^(?:node|deno|bun|python[\d.]*|ruby|perl|php)(?:\.exe)?$/i;
const FILE_EXTENSION = /[^/\\.]\.\w+$/;
const SHELL_SCRIPT_FILE = /\.(?:sh|bash|zsh|ksh|ps1|cmd|bat)$/i;
const PRINTS_OPERANDS = new Set(["echo", "printf"]);
// The escapes printf, `echo -e` and zsh's echo print as the characters they name.
const PRINTED_ESCAPE = /\\([nrt\\])/g;
const PRINTED_CHARACTER = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);
const COPIES_INPUT = new Set(["cat", "tee"]);
// Commands that run the command string given after `-c` or `--command`.
const RUNS_COMMAND_STRING = /^(?:flock|su|runuser|script)$/;
// What a `$` expands without braces: a digit, a name or a special parameter.
const PARAMETER = /\d|\w+|[@*#?$!-]/y;
// A word after these still starts a command; `time` times the pipeline after it.
const COMMAND_KEYWORDS = new Set([...SHELL_KEYWORDS, "time", "function"]);
// In a backtick a `\` quotes `$`, a backtick or `\`, and `"` too inside double quotes.
const BACKTICK_ESCAPE = /\\([$`\\])/g;
const QUOTED_BACKTICK_ESCAPE = /\\([$`\\"])/g;
// What follows a heredoc's `<<`: a `-` that strips leading tabs, then its delimiter word.
const HEREDOC_WORD = new RegExp(String.raw`(-?)[ \t]*(${SHELL_WORD})`, "y");

/** The script a step hands a shell or `eval`, or undefined when it hands none. */
function scriptOf(executable: string, args: ReadonlyArray<string>): string | undefined {
  if (executable === "eval") return args.join(" ");
  const scriptAfter = (flag: RegExp) => {
    const at = args.findIndex((arg) => flag.test(arg));
    return at === -1 ? undefined : args.slice(at + 1).join(" ");
  };
  if (POWERSHELL.test(executable)) return scriptAfter(/^-c(?:ommand)?$/i);
  if (WINDOWS_CMD.test(executable)) return scriptAfter(/^\/[ck]$/i);
  if (RUNS_COMMAND_STRING.test(executable)) {
    const at = args.findIndex((arg) => /^(?:-[a-z]*c|--command(?:=[\s\S]*)?)$/.test(arg));
    const flag = args[at];
    if (flag === undefined) return undefined;
    return flag.startsWith("--command=") ? flag.slice("--command=".length) : args[at + 1];
  }
  // `env -S` splits its string into the command it runs, before the words after it.
  if (executable === "env") {
    const at = args.findIndex((arg) => /^(?:-S|--split-string(?:=|$))/.test(arg));
    const split = args[at]?.replace(/^(?:-S|--split-string=?)/, "");
    if (split === undefined) return undefined;
    return [...(split === "" ? [] : [split]), ...args.slice(at + 1)].join(" ");
  }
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

const handsScript = (name: string) =>
  name === "eval" ||
  name === "env" ||
  POSIX_SHELL.test(name) ||
  POWERSHELL.test(name) ||
  WINDOWS_CMD.test(name) ||
  RUNS_COMMAND_STRING.test(name);

/** The word git reads as its subcommand when its own options start at `index`. */
function gitSubcommand(words: ReadonlyArray<string>, index: number): string {
  let at = index;
  for (let word = words[at]; word?.startsWith("-"); word = words[at]) {
    at += GIT_VALUE_OPTIONS.has(word) ? 2 : 1;
  }
  return words[at] ?? "";
}

// What a command's steps showed: git given an expansion for its subcommand, and a history-write
// word, which together may make a write (`g() { git "$@"; }; g push`).
interface GitClues {
  expandedSubcommand: boolean;
  writeWord: boolean;
}

/** Where the command a step runs starts, after keywords, assignments and command prefixes. */
function commandIndex(words: ReadonlyArray<string>): number {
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
  return index;
}

/**
 * Whether text a step reads on stdin may run as a shell script: not when another language's
 * interpreter reads it, nor when cat or tee copies it only to files that are not shell scripts.
 */
function mayRunAsScript(words: ReadonlyArray<string>, outputs: ReadonlyArray<string>): boolean {
  const index = commandIndex(words);
  const name = basename(words[index] ?? "");
  if (OTHER_LANGUAGE.test(name)) return false;
  if (!COPIES_INPUT.has(name) || outputs.length === 0) return true;
  const operands =
    name === "tee" ? words.slice(index + 1).filter((word) => !word.startsWith("-")) : [];
  return [...outputs, ...operands].some(
    (file) => file !== "/dev/null" && (!FILE_EXTENSION.test(file) || SHELL_SCRIPT_FILE.test(file)),
  );
}

function isGitWriteStep(words: ReadonlyArray<string>, depth: number, clues: GitClues): boolean {
  clues.writeWord ||= words.some((word) => GIT_HISTORY_WRITE.has(word.replace(/^\w+=/, "")));
  const index = commandIndex(words);
  // `"$GIT" push`, `$SHELL -c '…'`: an expansion that names the command may name either.
  if (basename(words[index] ?? "").includes(EXPANSION)) {
    if (GIT_HISTORY_WRITE.has(gitSubcommand(words, index + 1))) return true;
    const script = scriptOf("sh", words.slice(index + 1));
    if (script !== undefined && readsGitWrite(script, depth + 1, "script", clues)) return true;
  }
  if (PRINTS_OPERANDS.has(basename(words[index] ?? ""))) return false;
  // Another command may run git after its own options and operands (`setsid`, `flock f`, `-exec`).
  for (const [at, word] of words.entries()) {
    const name = basename(word);
    if (GIT.test(name)) {
      const subcommand = gitSubcommand(words, at + 1);
      if (GIT_HISTORY_WRITE.has(subcommand)) return true;
      clues.expandedSubcommand ||= subcommand.includes(EXPANSION);
    } else if (handsScript(name)) {
      // The words after a script are its arguments or another command's (`find -exec … \;`).
      const script = scriptOf(name, words.slice(at + 1));
      if (script !== undefined && readsGitWrite(script, depth + 1, "script", clues)) return true;
    }
  }
  return false;
}

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  // An unquoted delimiter leaves the text's substitutions to run, as in double quotes.
  readonly expands: boolean;
  // Whether its text may run as a shell script, known once its step ends.
  script: boolean;
}

type Reading = "script" | "expansions";

/**
 * Whether a shell reading `text` `depth` scripts deep runs a git write, reading it as a script or,
 * as heredoc text with an unquoted delimiter, for its substitutions only. One forward pass reads
 * quotes, expansions, comments, `case` and heredocs as bash does, so no two readings disagree.
 */
function readsGitWrite(text: string, depth: number, reading: Reading, clues: GitClues): boolean {
  if (depth > SHELL_SCRIPT_DEPTH_MAX) return true;
  let found = false;
  let quoteNesting = 0;
  // Heredocs a line opened; their text starts after its newline, even inside a substitution.
  const heredocs: Array<Heredoc> = [];

  const readNested = (body: string, bodyDepth: number, bodyReading: Reading) => {
    found ||= readsGitWrite(body, bodyDepth, bodyReading, clues);
  };

  // A backtick substitution from its backtick at `open`; returns its closing backtick.
  const backtick = (open: number, scriptDepth: number, escape: RegExp): number => {
    let end = open + 1;
    while (end < text.length && text[end] !== "`") end += text[end] === "\\" ? 2 : 1;
    end = Math.min(end, text.length);
    readNested(text.slice(open + 1, end).replace(escape, "$1"), scriptDepth + 1, "script");
    return end;
  };

  // Where the expansion whose `$` is at `dollar` ends, or undefined when that `$` is a character.
  const expansionEnd = (dollar: number, scriptDepth: number, quoted: boolean) => {
    const next = text[dollar + 1];
    if (next === "(") return commands(dollar + 2, scriptDepth + 1, true);
    if (next === "{") return braced(dollar + 2, scriptDepth, quoted);
    PARAMETER.lastIndex = dollar + 1;
    const name = PARAMETER.exec(text)?.[0];
    return name === undefined ? undefined : dollar + name.length;
  };

  // Double-quoted text from `start` to its closing `"`, or heredoc text to the end when `closes`
  // is false; returns where it ends and its value.
  const quotedText = (start: number, scriptDepth: number, closes: boolean): [number, string] => {
    let value = "";
    let index = start;
    quoteNesting += 1;
    if (quoteNesting > QUOTE_NESTING_MAX) found = true;
    for (; index < text.length && !found; index += 1) {
      const char = text.charAt(index);
      if (char === "\\") {
        const escaped = text.charAt(index + 1);
        index += 1;
        if (escaped !== "\n") value += /[$`"\\]/.test(escaped) ? escaped : char + escaped;
      } else if (char === '"' && closes) {
        break;
      } else if (char === "`") {
        index = backtick(index, scriptDepth, QUOTED_BACKTICK_ESCAPE);
        value += EXPANSION;
      } else {
        const end = char === "$" ? expansionEnd(index, scriptDepth, true) : undefined;
        value += end === undefined ? char : EXPANSION;
        index = end ?? index;
      }
    }
    quoteNesting -= 1;
    return [index, value];
  };

  // A `${…}` expansion from after its `{`; returns its closing `}`. Quotes, `$'…'` included, group
  // inside it even within double quotes (bash's default `extquote`).
  const braced = (start: number, scriptDepth: number, quoted: boolean): number => {
    let index = start;
    quoteNesting += 1;
    if (quoteNesting > QUOTE_NESTING_MAX) found = true;
    for (; index < text.length && !found; index += 1) {
      const char = text[index];
      if (char === "\\") index += 1;
      else if (char === "}") break;
      else if (char === "'") index = Math.max(index, text.indexOf("'", index + 1));
      else if (char === '"') [index] = quotedText(index + 1, scriptDepth, true);
      else if (char === "`") {
        index = backtick(index, scriptDepth, quoted ? QUOTED_BACKTICK_ESCAPE : BACKTICK_ESCAPE);
      } else if (char === "$" && text[index + 1] === "'") {
        index = Math.max(index + 1, ansiQuotedEnd(text, index + 2));
      } else if (char === "$") index = expansionEnd(index, scriptDepth, quoted) ?? index;
    }
    quoteNesting -= 1;
    return index;
  };

  // Reads the text of the heredocs a line opened, after its newline at `newline`; returns the
  // newline that ends their last delimiter line, or the end.
  const heredocTexts = (newline: number, scriptDepth: number): number => {
    let next = newline + 1;
    for (const heredoc of heredocs.splice(0)) {
      const body = heredocBody(text, next, heredoc);
      const content = text.slice(next, body.end);
      // A shell may be fed the text and run it.
      if (heredoc.script) readNested(content, scriptDepth + 1, "script");
      if (heredoc.expands) readNested(content, scriptDepth, "expansions");
      next = body.next;
    }
    return Math.min(next - 1, text.length);
  };

  // Commands from `start`, to the end or, with `closer`, to the `)` that closes them, returned.
  const commands = (start: number, scriptDepth: number, closer: boolean): number => {
    if (scriptDepth > SHELL_SCRIPT_DEPTH_MAX) {
      found = true;
      return text.length;
    }
    let words: Array<string> = [];
    let word: string | undefined;
    let plain = true;
    let commandPosition = true;
    let previous: string | undefined;
    // What the word after a redirection operator is: a file it writes, another target, or a
    // here-string's text.
    let redirected: "output" | "target" | "text" | undefined;
    let outputs: Array<string> = [];
    let stepHeredocs: Array<Heredoc> = [];
    let hereStrings: Array<string> = [];
    // What echo or printf printed into a pipe, which a shell after it runs.
    let printed: string | undefined;
    let parens = 0;
    const cases: Array<"subject" | "in" | "pattern" | "body"> = [];

    const append = (part: string, literal = false) => {
      word = (word ?? "") + part;
      plain &&= literal;
    };
    const endWord = () => {
      if (word === undefined) return;
      const value = word;
      const keyword = plain ? value : "";
      const operand = redirected;
      word = undefined;
      plain = true;
      redirected = undefined;
      if (operand === "output") outputs.push(value);
      else if (operand === "text") hereStrings.push(value);
      if (operand !== undefined) return;
      const state = cases.at(-1);
      if (state === "subject") cases[cases.length - 1] = "in";
      else if (state === "in") cases[cases.length - 1] = "pattern";
      else if (state === "pattern" || (state === "body" && commandPosition && keyword === "esac")) {
        if (keyword !== "esac") return;
        cases.pop();
        commandPosition = false;
      } else if (commandPosition && keyword === "case") cases.push("subject");
      else {
        words.push(value);
        const keepsPosition =
          COMMAND_KEYWORDS.has(keyword) ||
          previous === "function" ||
          (previous === "time" && keyword === "-p");
        previous = commandPosition ? keyword : undefined;
        commandPosition &&= keepsPosition;
      }
    };
    const endStep = (piped = false) => {
      endWord();
      const script = mayRunAsScript(words, outputs);
      for (const heredoc of stepHeredocs) heredoc.script = script;
      if (script) for (const text of hereStrings) readNested(text, scriptDepth + 1, "script");
      if (words.length > 0) {
        const index = commandIndex(words);
        const name = basename(words[index] ?? "");
        const readsStdin =
          (handsScript(name) && scriptOf(name, words.slice(index + 1)) === undefined) ||
          name.includes(EXPANSION);
        if (printed !== undefined && readsStdin) readNested(printed, scriptDepth + 1, "script");
        printed =
          piped && PRINTS_OPERANDS.has(name) ? printedText(words.slice(index + 1)) : undefined;
        if (isGitWriteStep(words, scriptDepth, clues)) found = true;
      }
      words = [];
      outputs = [];
      stepHeredocs = [];
      hereStrings = [];
      commandPosition = true;
      previous = undefined;
      redirected = undefined;
    };

    for (let index = start; index < text.length && !found; index += 1) {
      const char = text.charAt(index);
      const next = text.charAt(index + 1);
      if (char === "\\") {
        // A `\` before a line break joins the lines.
        if (next === "\n") index += 1;
        else if (next === "\r" && text[index + 2] === "\n") index += 2;
        else {
          append(next || char);
          index += 1;
        }
      } else if (char === " " || char === "\t" || (char === "\r" && (next === "\n" || !next))) {
        // A `\r` elsewhere is part of the word, as bash reads it.
        endWord();
      } else if (char === "\n") {
        endStep();
        if (heredocs.length > 0) index = heredocTexts(index, scriptDepth);
      } else if (char === "#" && word === undefined) {
        const lineEnd = text.indexOf("\n", index);
        index = (lineEnd === -1 ? text.length : lineEnd) - 1;
      } else if (char === "'") {
        // An unclosed quote reads as a character, so the text after it is still read.
        const close = text.indexOf("'", index + 1);
        append(close === -1 ? char : text.slice(index + 1, close));
        index = Math.max(index, close);
      } else if (char === '"' || (char === "$" && next === '"')) {
        const [end, value] = quotedText(index + (char === "$" ? 2 : 1), scriptDepth, true);
        append(value);
        index = end;
      } else if (char === "$" && next === "'" && ansiQuotedEnd(text, index + 2) > index + 1) {
        const end = ansiQuotedEnd(text, index + 2);
        const content = text.slice(index + 2, end);
        // An escape other than a quote's may spell any character.
        append(/\\[^'"\\]/.test(content) ? EXPANSION : content.replace(/\\([\s\S])/g, "$1"));
        index = end;
      } else if (char === "$") {
        const end = expansionEnd(index, scriptDepth, false);
        append(end === undefined ? char : EXPANSION, end === undefined);
        index = end ?? index;
      } else if (char === "`") {
        index = backtick(index, scriptDepth, BACKTICK_ESCAPE);
        append(EXPANSION);
      } else if ((char === "<" || char === ">") && next === "(") {
        index = commands(index + 2, scriptDepth + 1, true);
        append(EXPANSION);
      } else if (char === "<" || char === ">" || (char === "&" && next === ">")) {
        // A number or `{name}` right before the operator names the file descriptor it redirects.
        const descriptor = plain && /^(?:\d+|\{\w+\})$/.test(word ?? "") ? word : undefined;
        if (descriptor !== undefined) word = undefined;
        endWord();
        commandPosition = false;
        if (char === "<" && next === "<" && text[index + 2] !== "<") {
          const opened = heredocs.length;
          index = heredocAt(text, index + 2, heredocs) - 1;
          stepHeredocs.push(...heredocs.slice(opened));
        } else {
          REDIRECTION_OPERATOR.lastIndex = index;
          const operator = REDIRECTION_OPERATOR.exec(text)?.[0] ?? char;
          const output = OUTPUT_REDIRECTION.has(operator) && (descriptor ?? "1") === "1";
          redirected = operator === "<<<" ? "text" : output ? "output" : "target";
          index += operator.length - 1;
        }
      } else if (char === ";") {
        endStep();
        // `;;`, `;&` and `;;&` end a `case` branch.
        if (next === ";" || next === "&") {
          if (cases.at(-1) === "body") cases[cases.length - 1] = "pattern";
          index += next === ";" && text[index + 2] === "&" ? 2 : 1;
        }
      } else if ((char === "|" || char === "(") && cases.at(-1) === "pattern") {
        // A `|` joins patterns, and a `(` may open them.
        endWord();
      } else if (char === "&" || char === "|") {
        endStep(char === "|" && next !== "|");
        if (next === char || (char === "|" && next === "&")) index += 1;
      } else if (char === "(") {
        endStep();
        parens += 1;
      } else if (char === ")") {
        endStep();
        if (cases.at(-1) === "pattern") cases[cases.length - 1] = "body";
        else if (parens > 0) parens -= 1;
        else if (closer) return index;
      } else {
        append(char, true);
      }
    }
    endStep();
    return text.length;
  };

  if (reading === "script") commands(0, depth, false);
  else quotedText(0, depth, false);
  return found;
}

/** What echo or printf prints given these words, read with the escapes printf turns. */
function printedText(words: ReadonlyArray<string>): string {
  return words
    .join(" ")
    .replace(PRINTED_ESCAPE, (_, char: string) => PRINTED_CHARACTER.get(char) ?? char);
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
    script: true,
  });
  return start + match[0].length;
}

/** A heredoc's body from `start`: where it ends, and where the line after its delimiter starts. */
function heredocBody(command: string, start: number, { delimiter, stripTabs }: Heredoc) {
  for (let lineStart = start; lineStart < command.length;) {
    const newline = command.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? command.length : newline;
    // The reader takes a `\r` for a blank, so the delimiter word stops before one.
    const line = command.slice(lineStart, lineEnd).replace(/\r$/, "");
    if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) {
      return { end: lineStart, next: lineEnd + 1 };
    }
    lineStart = lineEnd + 1;
  }
  return { end: command.length, next: command.length + 1 };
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
 * it hands a shell, as Codex runs every command. A git word counts anywhere in a step that echo or
 * printf does not just print, and `git "$@"` when the command holds a write word. A heredoc's text
 * reads as a script unless it feeds another language or cat or tee copy it only to non-scripts.
 */
export function runsGitWrite(command: string): boolean {
  const clues = { expandedSubcommand: false, writeWord: false };
  return (
    readsGitWrite(command, 0, "script", clues) || (clues.expandedSubcommand && clues.writeWord)
  );
}

/** A thread that holds no repository slot, so it may not land or run check:changed either. */
export function isNonImplementationThread(
  thread: Pick<OrchestrationV2AppThread, "interactionMode" | "reviewAssignment" | "tags">,
): boolean {
  if (thread.interactionMode === "plan") return true;
  if (thread.reviewAssignment !== undefined) return true;
  return thread.tags?.some(isNonImplementationTag) === true;
}
