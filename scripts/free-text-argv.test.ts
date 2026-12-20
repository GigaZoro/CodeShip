// @effect-diagnostics nodeBuiltinImport:off - Reads the repository's tracked instruction files.
// @test-input ../.agents/skills/**/*.md
// @test-input ../automations/*.md
// @test-input ../skills/**/*.md
// @test-input ../docs/**/*.md
// @test-input ../packages/provider-core/src/server/*Instructions.ts
// @test-input ../AGENTS.md
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import ts from "typescript-legacy";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";

// SentinelOne on a managed Mac kills a node process (exit 137, no output) when its working directory
// joined with its last argument passes 1 KiB (AB#13767), so instructions pass comments, briefs and
// tool arguments by file or stdin.
const root = NodePath.resolve(import.meta.dirname, "..");
const INPUTS = [
  ".agents/skills/**/*.md",
  "AGENTS.md",
  "automations/*.md",
  "docs/**/*.md",
  "packages/provider-core/src/server/*Instructions.ts",
  "skills/**/*.md",
];
// Release notes record what shipped; agents do not follow them.
const NOT_INSTRUCTIONS = ["docs/release-notes.md", "docs/release-notes.d/*.md"];

// A lone `-` reads stdin; `@path` is the Azure CLI's file form.
const INLINE_FREE_TEXT_FLAG =
  /--(?:comment|body|criteria|text|input|reason|description|done|error)(?:=|[ \t]+)(?!-(?![\w-])|@)\S/u;

type Shell = "posix" | "powershell";

// Code that names no shell, as a code span, an unlabelled fence or a prompt's text, may run in either.
const EITHER_SHELL: ReadonlyArray<Shell> = ["posix", "powershell"];
const FENCE_SHELLS = new Map<string, ReadonlyArray<Shell>>([
  ...["sh", "bash", "zsh", "shell", "console"].map((lang) => [lang, ["posix"]] as const),
  ...["powershell", "pwsh", "ps1"].map((lang) => [lang, ["powershell"]] as const),
]);
const shellsOf = (lang: string | null | undefined) =>
  FENCE_SHELLS.get(lang?.toLowerCase() ?? "") ?? EITHER_SHELL;

interface Word {
  readonly text: string;
  readonly redirect: boolean;
  /** The word, inside its quotes if it has them, is one variable, substitution or `${...}`. */
  readonly expansion: boolean;
}

const BLANK = /\s/u;
const ENDS_WORD = /[\s;&|()<>]/u;
const OPERATOR = /;;&|;;|;&|&&|\|\||\|&|[;&|(]/y;
// A descriptor number or PowerShell's `*` right before the operator belongs to it, as `&` does to `&>`.
const REDIRECT = /(?:\d+|\*)?(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)|&>>?/y;
// Instructions write `<name>` for a value to fill in, which a shell would read as two redirects; a name
// glued to a word after it, as in `<in>out` or `<in>"$out"`, is two redirects.
const PLACEHOLDER = /<[A-Za-z][^\s<>]*>(?![\w"'$])/y;
// PowerShell variable names ignore case.
const VARIABLE = /^\$(?:(?:env:)?[A-Za-z_]\w*|[\d@*#?$!-])$/iu;
const PROCESS_SUBSTITUTION = /[<>]\(/y;
// A POSIX parameter whose name a pattern follows, as in `${x#'}'}`: a single quote there quotes even in a
// double-quoted string, where after `-`, `=`, `?` or `+` it is a plain character.
const PATTERN_PARAMETER = /(?:[#!](?=[\w@*#?$!-]))?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?=[#%/^,])/y;
// A bracket standing alone ends a command too, as in `[ cmd - ]` or a PowerShell `{ ... }` block.
const BRACKETS = new Set(["{", "}", "[", "]", "[[", "]]"]);
// Reserved words after which the next word still starts a command, so may be `case`.
const PREFIX_WORDS = new Set(["!", "if", "elif", "then", "else", "while", "until", "do"]);
// A case reads its subject, then `in`, then each item's patterns up to a `)`.
const AFTER_CASE_WORD = {
  subject: "in",
  in: "pattern",
  pattern: "patterns",
  patterns: "patterns",
} as const;
const CASE_ITEM_ENDS = new Set([";;", ";&", ";;&"]);

type Nesting =
  | { readonly kind: "group" }
  | { readonly kind: "case"; phase: keyof typeof AFTER_CASE_WORD | "body" };

interface CommandFrame {
  readonly kind: "command";
  /** What ends a substitution's commands: `)` for `$(`, `<(`, `>(` and PowerShell's `(` and `@(`, a backtick for a POSIX one. */
  readonly stop: ")" | "`" | undefined;
  /**
   * Where the substitution whose output stands in its word opens; -1 for the line's own commands and for a
   * process substitution, which passes a path.
   */
  readonly opened: number;
  /** Where its commands start, after the substitution's opening delimiter. */
  readonly interior: number;
  readonly parent: CommandFrame | undefined;
  /** A POSIX backtick substitution in a double-quoted string, whose `\"` quotes as `"` does. */
  readonly escapedQuotes: boolean;
  /** Subshells and POSIX `case` commands open in these commands, innermost last. */
  readonly nest: Array<Nesting>;
  /** Only reserved words such as `then` so far in this command, so the next word may be `case`. */
  atStart: boolean;
  words: Array<Word>;
  /** `text` holds the word up to `from`, each substitution in it as its delimiters alone. */
  word:
    | { readonly start: number; readonly redirect: boolean; text: string; from: number }
    | undefined;
}
interface ParameterFrame {
  readonly kind: "parameter";
  readonly opened: number;
  /** In a double-quoted string. */
  readonly quoted: boolean;
  /** A single quote quotes: outside a double-quoted string, or in a pattern. */
  readonly singleQuotes: boolean;
}
interface DoubleQuoteFrame {
  readonly kind: "double-quote";
  /** Opened and closed by `\"`, in a POSIX backtick substitution in a double-quoted string. */
  readonly escaped: boolean;
}
type Frame = CommandFrame | DoubleQuoteFrame | ParameterFrame;

/**
 * The simple commands of a line as `shell` reads it, redirect targets and whole expansions marked, and each
 * substitution's commands as commands of their own. A single quote nothing closes is a plain character; any
 * other open construct runs to the end of the line. One pass with a stack: each search for a closing quote is
 * memoized and a word copies no substitution's commands, so the reader stays linear.
 */
function shellCommands(line: string, shell: Shell): ReadonlyArray<ReadonlyArray<Word>> {
  const posix = shell === "posix";
  const escape = posix ? "\\" : "`";
  const absent = new Set<string>();
  const after = (char: string, open: number) => {
    const at = absent.has(char) ? -1 : line.indexOf(char, open + 1);
    if (at < 0) absent.add(char);
    return at < 0 ? open + 1 : at + 1;
  };
  const matchesAt = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.test(line);
  };
  const commands: Array<ReadonlyArray<Word>> = [];
  // Where each substitution and `${...}` that closed ends, by where it opens.
  const closedAt = new Map<number, number>();
  const stack: Array<Frame> = [];
  let i = 0;
  let owner: CommandFrame | undefined;
  const open = (
    stop: CommandFrame["stop"],
    opened: number,
    interior: number,
    escapedQuotes = false,
  ) => {
    owner = {
      kind: "command",
      stop,
      opened,
      interior,
      parent: owner,
      escapedQuotes,
      nest: [],
      atStart: true,
      words: [],
      word: undefined,
    };
    stack.push(owner);
    i = interior;
  };
  const collapse = (frame: CommandFrame, end: number) => {
    const word = frame.parent?.word;
    if (!word) return;
    word.text += line.slice(word.from, frame.interior);
    word.from = end;
  };
  const close = (width = 1) => {
    const frame = stack.pop()!;
    if (frame.kind === "command") {
      collapse(frame, i);
      owner = frame.parent;
    }
    if (frame.kind !== "double-quote" && frame.opened >= 0) closedAt.set(frame.opened, i + width);
    i += width;
  };
  const startWord = (frame: CommandFrame, redirect: boolean) => {
    frame.word = { start: i, redirect, text: "", from: i };
  };
  const endCommand = (frame: CommandFrame) => {
    if (frame.words.length > 0) commands.push(frame.words);
    frame.words = [];
    frame.atStart = true;
  };
  const readWord = (frame: CommandFrame, text: string) => {
    const top = frame.nest[frame.nest.length - 1];
    const atStart = frame.atStart;
    frame.atStart = atStart && PREFIX_WORDS.has(text);
    if (top?.kind === "case" && top.phase !== "body") {
      if (top.phase === "pattern" && text === "esac") frame.nest.pop();
      else top.phase = AFTER_CASE_WORD[top.phase];
    } else if (atStart && text === "case") frame.nest.push({ kind: "case", phase: "subject" });
    else if (atStart && text === "esac" && top?.kind === "case") frame.nest.pop();
  };
  const readOperator = (frame: CommandFrame, operator: string) => {
    const top = frame.nest[frame.nest.length - 1];
    if (operator === "(") {
      if (top?.kind === "case" && top.phase === "pattern") top.phase = "patterns";
      else frame.nest.push({ kind: "group" });
    } else if (CASE_ITEM_ENDS.has(operator) && top?.kind === "case" && top.phase === "body") {
      top.phase = "pattern";
    }
  };
  // A `)` ends a case pattern or a subshell before it can end a substitution; a case it finds unfinished
  // ends with it.
  const closesNest = (frame: CommandFrame) => {
    let top = frame.nest[frame.nest.length - 1];
    while (top?.kind === "case" && top.phase !== "pattern" && top.phase !== "patterns") {
      frame.nest.pop();
      top = frame.nest[frame.nest.length - 1];
    }
    if (top?.kind === "group") frame.nest.pop();
    else if (top) top.phase = "body";
    return top !== undefined;
  };
  const endWord = (frame: CommandFrame, at: number) => {
    const { start, redirect, text: head, from } = frame.word!;
    frame.word = undefined;
    const text = head + line.slice(from, at);
    if (!redirect && BRACKETS.has(text)) return endCommand(frame);
    if (!text) return;
    if (posix && !redirect) readWord(frame, text);
    // A backtick substitution in a double-quoted string escapes the quotes of its own words.
    const quote = /^\\?"/u.exec(text)?.[0] ?? "";
    const cut = text.length >= 2 * quote.length && text.endsWith(quote) ? quote.length : 0;
    const expansion =
      VARIABLE.test(text.slice(cut, text.length - cut)) || closedAt.get(start + cut) === at - cut;
    frame.words.push({ text, redirect, expansion });
  };
  open(undefined, -1, 0);
  // A substitution, a POSIX `${...}` and a PowerShell `${name}` start in a word, a double-quoted string or
  // a `${...}`.
  const startsExpansion = () => {
    const top = stack[stack.length - 1]!;
    const quoted = top.kind === "double-quote" || (top.kind === "parameter" && top.quoted);
    if (line[i] === "$" && line[i + 1] === "(") open(")", i, i + 2);
    else if (posix && line[i] === "`") open("`", i, i + 1, quoted);
    else if (posix && line[i] === "$" && line[i + 1] === "{") {
      const singleQuotes = !quoted || matchesAt(PATTERN_PARAMETER, i + 2);
      stack.push({ kind: "parameter", opened: i, quoted, singleQuotes });
      i += 2;
    } else if (!posix && line[i] === "$" && line[i + 1] === "{") {
      const end = after("}", i + 1);
      if (end > i + 2) closedAt.set(i, end);
      i = end;
    } else return false;
    return true;
  };
  while (i < line.length) {
    const frame = stack[stack.length - 1]!;
    const char = line[i]!;
    if (frame.kind === "double-quote") {
      if (frame.escaped && line.startsWith('\\"', i)) close(2);
      else if (char === escape || (!posix && char === '"' && line[i + 1] === '"')) i += 2;
      else if (char === '"' && !frame.escaped) close();
      else if (!startsExpansion()) i++;
    } else if (frame.kind === "parameter") {
      if (char === "\\") i += 2;
      else if (char === "}") close();
      else if (char === "'" && frame.singleQuotes) i = after("'", i);
      else if (char === '"') {
        stack.push({ kind: "double-quote", escaped: false });
        i++;
      } else if (!startsExpansion()) i++;
    } else if (frame.word) {
      if (frame.escapedQuotes && line.startsWith('\\"', i)) {
        stack.push({ kind: "double-quote", escaped: true });
        i += 2;
      } else if (char === escape) i += 2;
      else if (posix && char === "`" && frame.stop === "`") endWord(frame, i);
      else if (!posix && (char === "(" || (char === "@" && line[i + 1] === "("))) {
        open(")", i, i + (char === "(" ? 1 : 2));
      } else if (char === "'") i = after("'", i);
      else if (char === '"') {
        stack.push({ kind: "double-quote", escaped: false });
        i++;
      } else if (char === "<" && matchesAt(PLACEHOLDER, i)) i = PLACEHOLDER.lastIndex;
      else if (ENDS_WORD.test(char)) endWord(frame, i);
      else if (!startsExpansion()) i++;
    } else if (BLANK.test(char)) i++;
    else if (char === "#") break;
    else if (char === "`" && frame.stop === "`") {
      endCommand(frame);
      close();
    } else if (char === ")") {
      const nested = posix && closesNest(frame);
      endCommand(frame);
      if (!nested && frame.stop === ")") close();
      else i++;
    } else if (posix && matchesAt(PROCESS_SUBSTITUTION, i)) {
      startWord(frame, false);
      open(")", -1, i + 2);
    } else if (!matchesAt(PLACEHOLDER, i) && matchesAt(REDIRECT, i)) {
      i = REDIRECT.lastIndex;
      while (i < line.length && BLANK.test(line[i]!)) i++;
      startWord(frame, true);
    } else if ((posix || char !== "(") && matchesAt(OPERATOR, i)) {
      const operator = line.slice(i, OPERATOR.lastIndex);
      i = OPERATOR.lastIndex;
      if (posix) readOperator(frame, operator);
      endCommand(frame);
    } else startWord(frame, false);
  }
  for (const frame of stack.reverse()) {
    if (frame.kind !== "command") continue;
    if (frame.word) endWord(frame, line.length);
    endCommand(frame);
    collapse(frame, line.length);
  }
  return commands;
}

const argumentsOf = (command: ReadonlyArray<Word>) => command.filter((word) => !word.redirect);

interface Interpreter {
  /** Short options that take the code or module, the rest of their word or else the next word, and end the options, as python's `-c` and `-m`. */
  readonly codeOptions: string;
  /** Short options that take a value: the rest of their word, or else the next word. */
  readonly valued: string;
  /** Short options that read the script from stdin, so every operand is argv. */
  readonly stdinScript: string;
  /** Long options whose `=value` is the code. */
  readonly longCode: ReadonlyArray<string>;
  readonly longValued: ReadonlyArray<string>;
  /** A shell also sets options with `+`, as in `+o posix`. */
  readonly plus: boolean;
}

const SHELL: Interpreter = {
  codeOptions: "",
  valued: "oO",
  stdinScript: "s",
  longCode: [],
  longValued: ["--rcfile", "--init-file"],
  plus: true,
};
const PYTHON: Interpreter = {
  codeOptions: "cm",
  valued: "WX",
  stdinScript: "",
  longCode: [],
  longValued: [],
  plus: false,
};
const INTERPRETERS = new Map<string, Interpreter>([
  [
    "node",
    {
      codeOptions: "",
      valued: "rC",
      stdinScript: "",
      longCode: ["--eval", "--print"],
      longValued: [
        "--require",
        "--import",
        "--loader",
        "--experimental-loader",
        "--input-type",
        "--conditions",
        "--env-file",
        "--env-file-if-exists",
        "--disable-warning",
        "--redirect-warnings",
        "--title",
      ],
      plus: false,
    },
  ],
  ["python", PYTHON],
  ["python3", PYTHON],
  ["sh", SHELL],
  ["bash", SHELL],
  ["zsh", SHELL],
]);

/**
 * The words an interpreter passes its script as argv. Options come first; the first word after them is the
 * script, or the code of `-c` or `-e`, unless an option already holds the code or reads the script from stdin;
 * python's `-c` and `-m` end the options, so every word after their value is argv.
 */
function interpreterArgv(interpreter: Interpreter, words: ReadonlyArray<string>) {
  let script = 1;
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") {
      i++;
      break;
    }
    if (word.length < 2 || !(word[0] === "-" || (interpreter.plus && word[0] === "+"))) break;
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals < 0 ? word : word.slice(0, equals);
      if (equals >= 0 && interpreter.longCode.includes(name)) script = 0;
      else if (equals < 0 && interpreter.longValued.includes(name)) i++;
      continue;
    }
    for (let k = 1; k < word.length; k++) {
      const option = word[k]!;
      const rest = k < word.length - 1;
      if (interpreter.stdinScript.includes(option)) script = 0;
      if (interpreter.codeOptions.includes(option)) return words.slice(i + (rest ? 1 : 2));
      if (interpreter.valued.includes(option)) {
        if (!rest) i++;
        break;
      }
    }
  }
  return words.slice(i + script);
}

function endsInExpansion(command: ReadonlyArray<Word>) {
  const args = argumentsOf(command);
  const words = args.map((word) => word.text);
  const at = words.findIndex((word) => INTERPRETERS.has(word));
  const interpreter = INTERPRETERS.get(words[at] ?? "");
  if (!interpreter) return false;
  // The argv is a suffix of the words, so its last word is the command's.
  const argv = interpreterArgv(interpreter, words.slice(at + 1));
  return (
    argv.length > 0 &&
    args[args.length - 1]!.expansion &&
    !/^--[\w-]+-file$/u.test(argv[argv.length - 2] ?? "")
  );
}

// PowerShell variable names ignore case.
const ACP_MCP_CALL = /(?:\bacp-mcp-call(?:\.cmd)?|^\$\{?(?:env:)?T3_ACP_MCP_CALL\}?)$/iu;

/** acp-mcp-call reads its arguments only from stdin, so any word after the tool but a lone `-`, `@file` too, is inline. */
function passesAcpArguments(command: ReadonlyArray<Word>) {
  const words = argumentsOf(command).map((word) => word.text);
  const at = words.findIndex((word) => ACP_MCP_CALL.test(word.replace(/["']/gu, "")));
  return at >= 0 && words.slice(at + 2).some((word) => word !== "-");
}

const commandsOf = (span: Span) => span.shells.flatMap((shell) => shellCommands(span.text, shell));

const FREE_TEXT_ARGV_RULES: ReadonlyArray<{
  readonly id: string;
  readonly fix: string;
  readonly hits: (span: Span) => boolean;
}> = [
  {
    id: "inline-free-text-flag",
    fix: "pass the text with --<flag>-file F, or --<flag> - and the text on stdin",
    hits: (span) => INLINE_FREE_TEXT_FLAG.test(span.text),
  },
  {
    id: "trailing-expansion",
    fix: "pipe the expansion through stdin instead of passing it last to an interpreter script",
    hits: (span) => commandsOf(span).some(endsInExpansion),
  },
  {
    id: "inline-acp-arguments",
    fix: "end the acp-mcp-call with - and feed the tool's JSON arguments on stdin",
    hits: (span) => commandsOf(span).some(passesAcpArguments),
  },
  {
    id: "html-code-element",
    fix: "write the command as Markdown code, which this guard reads",
    hits: (span) => span.htmlCode === true,
  },
];

interface Exemption {
  readonly file: string;
  readonly rule: string;
  readonly span: string;
  readonly why: string;
}

// Each entry names a span the rules flag that no file form can replace yet, and why. An entry that matches
// nothing fails.
const EXEMPT: ReadonlyArray<Exemption> = [
  ...(
    [
      ["docs/user/workflows.md", `t3 workflow start <name> --input '<json>'`],
      ["docs/user/workflows.md", `t3 workflow cancel <run> [--reason '<why>']`],
      [
        "docs/user/workflows.md",
        `t3 workflow withdraw --run <run> --wait <name> [--reason '<why>']`,
      ],
      ["skills/t3-workflows/SKILL.md", `t3 workflow start <name> --input '<json>'`],
      ["skills/t3-workflows/SKILL.md", `t3 workflow cancel <run> [--reason '<why>']`],
    ] as const
  ).map(([file, span]) => ({
    file,
    rule: "inline-free-text-flag",
    span,
    why: "the t3 CLI reads these from argv until AB#13780 gives it file and stdin forms",
  })),
  {
    file: "automations/ui-feedback-triage.md",
    rule: "inline-free-text-flag",
    span: `ado-similar.mjs --title "<title>" --text "<problem>" --files <paths>`,
    why: "ado-similar.mjs reads its search text only from --text until AB#13813 adds --text-file; --files follows it, so it is never last",
  },
];

/** The exemption that covers a hit: the hit holds its span, and the rest of the hit breaks no rule. */
function exemptionFor(file: string, hit: Span & { readonly rule: string }) {
  const rule = FREE_TEXT_ARGV_RULES.find((candidate) => candidate.id === hit.rule);
  return EXEMPT.find(
    (entry) =>
      entry.file === file &&
      entry.rule === hit.rule &&
      hit.text.includes(entry.span) &&
      // A word, not a blank, stands in for the span, so a flag whose value it is still breaks the rule.
      !rule?.hits({ ...hit, text: hit.text.replace(entry.span, "X") }),
  );
}

interface TextLine {
  readonly line: number;
  readonly text: string;
}

interface Span extends TextLine {
  /** The shells the text runs in; none for an HTML tag. */
  readonly shells: ReadonlyArray<Shell>;
  /** An HTML `<pre>` or `<code>` tag, whose element the guard refuses instead of reading. */
  readonly htmlCode?: boolean;
}

interface CodeSpan {
  readonly start: number;
  readonly end: number;
  readonly code: string;
}

/**
 * A line's code spans as CommonMark reads them: a run of backticks opens a span that the next run of the same
 * length closes, a run no later run matches is text, and one space pads each end of the code. Each run is
 * looked at once.
 */
function codeSpans(text: string): ReadonlyArray<CodeSpan> {
  const runs: Array<{ readonly at: number; readonly length: number }> = [];
  for (let at = text.indexOf("`"); at >= 0;) {
    let end = at;
    while (text[end] === "`") end++;
    runs.push({ at, length: end - at });
    at = text.indexOf("`", end);
  }
  const byLength = new Map<number, Array<number>>();
  runs.forEach((run, index) => {
    const same = byLength.get(run.length);
    if (same) same.push(index);
    else byLength.set(run.length, [index]);
  });
  const nextOfLength = new Map<number, number>();
  const spans: Array<CodeSpan> = [];
  for (let index = 0; index < runs.length;) {
    const run = runs[index]!;
    const same = byLength.get(run.length)!;
    let next = nextOfLength.get(run.length) ?? 0;
    while (next < same.length && same[next]! <= index) next++;
    nextOfLength.set(run.length, next);
    const close = same[next];
    if (close === undefined) {
      index++;
      continue;
    }
    const closing = runs[close]!;
    const code = text.slice(run.at + run.length, closing.at);
    const padded = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/u.test(code);
    spans.push({
      start: run.at,
      end: closing.at + closing.length,
      code: padded ? code.slice(1, -1) : code,
    });
    index = close + 1;
  }
  return spans;
}

/**
 * The line without its mark when it goes on on the next one in one of `joins`: a POSIX `\` no backslash
 * escapes, which the shell drops with the newline, or a PowerShell backtick after a blank, which keeps the blank.
 */
function continued(text: string, joins: ReadonlyArray<Shell>): string | undefined {
  let backslashes = 0;
  while (text[text.length - 1 - backslashes] === "\\") backslashes++;
  const posix = joins.includes("posix") && backslashes % 2 === 1;
  const powershell = joins.includes("powershell") && /[ \t]`$/u.test(text);
  return posix || powershell ? text.slice(0, -1) : undefined;
}

/** Lines that run in `shells`, each continued one joined to the next by the marks of `joins`. */
function shellLines(
  lines: ReadonlyArray<TextLine>,
  shells: ReadonlyArray<Shell>,
  joins = shells,
): ReadonlyArray<Span> {
  const joined: Array<Span> = [];
  let open: Span | undefined;
  for (const span of lines) {
    const rest = continued(span.text, joins);
    const current = {
      line: open?.line ?? span.line,
      text: (open?.text ?? "") + (rest ?? span.text),
      shells,
    };
    if (rest === undefined) joined.push(current);
    open = rest === undefined ? undefined : current;
  }
  if (open) joined.push(open);
  return joined;
}

// An agent reads a tag at a line start as text, like the `<dir>` placeholder a code span wraps onto, not as an
// HTML block that ends the paragraph and the span. GFM reads `\|` in a table cell's code as a pipe.
const markdown = unified()
  .data("micromarkExtensions", [{ disable: { null: ["htmlFlow"] } }])
  .use(remarkParse)
  .use(remarkGfm);
type MarkdownNode =
  | ReturnType<typeof markdown.parse>
  | ReturnType<typeof markdown.parse>["children"][number];
const HTML_CODE_TAG = /^<(?:pre|code)(?=[\s/>])/iu;

/**
 * Inline code and every line of a code block, as CommonMark reads them, and each HTML `<pre>` or `<code>`
 * tag. The guard refuses those elements instead of reading them: their text spans Markdown blocks and holds
 * entities. A heredoc body counts too: telling stdin from argv takes more of the shell's grammar than a lint
 * can read without misreading, and a false hit is only reworded.
 */
function commandSpans(text: string): ReadonlyArray<Span> {
  const spans: Array<Span> = [];
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start;
    const line = start?.line ?? 1;
    if (node.type === "inlineCode")
      spans.push({ line, text: node.value.replace(/\r?\n/gu, " "), shells: EITHER_SHELL });
    else if (node.type === "code") {
      const at = start?.offset ?? 0;
      // A fenced block's code starts on the line after its opening fence; an indented block's on its own.
      const first = /^ {0,3}(?:`{3}|~{3})/u.test(text.slice(at, at + 6)) ? line + 1 : line;
      const lines = node.value.split(/\r?\n/u).map((code, i) => ({ line: first + i, text: code }));
      spans.push(...shellLines(lines, shellsOf(node.lang)));
    } else if (node.type === "html") {
      if (HTML_CODE_TAG.test(node.value))
        spans.push({ line, text: node.value, shells: [], htmlCode: true });
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(markdown.parse(text));
  return spans;
}

/**
 * A rendered prompt line as commands: each code span, and the line around them with each span as a word, so
 * a command in a span ends where the span does and a span inside a command still stands as its argument. A
 * stdin dash or an `@file` span stays itself, so the flag before it still reads as taking a file form.
 */
function promptCommands({ line, text, shells }: Span): ReadonlyArray<Span> {
  const spans = codeSpans(text);
  let around = "";
  let from = 0;
  for (const span of spans) {
    around += text.slice(from, span.start) + (/^(?:-|@\S+)$/u.test(span.code) ? span.code : "X");
    from = span.end;
  }
  return [
    ...spans.map((span) => ({ line, text: span.code, shells })),
    { line, text: around + text.slice(from), shells },
  ];
}

const ruleHits = (spans: ReadonlyArray<Span>) =>
  spans.flatMap((span) =>
    FREE_TEXT_ARGV_RULES.filter((rule) => rule.hits(span)).map((rule) => ({
      ...span,
      rule: rule.id,
    })),
  );

const freeTextArgvHits = (text: string) => ruleHits(commandSpans(text));

const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "",
  b: "",
  f: "",
  v: "",
  "0": "",
};
const CODE_POINT_ESCAPE = /u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})/iuy;

type Lines = Array<{ line: number; text: string }>;
type Fill = (hole: ts.Node) => Lines;

/**
 * Every way each string expression of a TypeScript source renders, each line with the source line it starts
 * on: `+` joins operands, array elements are lines, and a hole (an interpolation or a non-string operand)
 * renders as X, then as each text it holds. Every line counts as a command, prose too (renderedSpans), since
 * a prompt can build its fences in ways no reading of the source follows.
 */
function renderedLines(source: string): ReadonlyArray<ReadonlyArray<TextLine>> {
  const file = ts.createSourceFile("instructions.ts", source, ts.ScriptTarget.Latest, true);
  const lineAt = (position: number) => file.getLineAndCharacterOfPosition(position).line + 1;
  const isString = (node: ts.Node): boolean =>
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node) ||
    (ts.isParenthesizedExpression(node) && isString(node.expression)) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      (isString(node.left) || isString(node.right)));
  // Prompts here build multi-line text as an array of lines joined with "\n".
  const isLines = (node: ts.Node): node is ts.ArrayLiteralExpression =>
    ts.isArrayLiteralExpression(node) && node.elements.some(isText);
  const isText = (node: ts.Node): boolean => isString(node) || isLines(node);
  const outermostTexts = (node: ts.Node): Array<ts.Node> => {
    if (isText(node)) return [node];
    const found: Array<ts.Node> = [];
    ts.forEachChild(node, (child) => {
      found.push(...outermostTexts(child));
    });
    return found;
  };
  const holes = (node: ts.Node): Array<ts.Node> => {
    if (isLines(node))
      return node.elements.flatMap((element) => (isText(element) ? holes(element) : [element]));
    if (ts.isTemplateExpression(node)) return node.templateSpans.map((span) => span.expression);
    if (ts.isParenthesizedExpression(node)) return holes(node.expression);
    if (ts.isBinaryExpression(node))
      return [node.left, node.right].flatMap((side) => (isString(side) ? holes(side) : [side]));
    return [];
  };
  const join = (lines: Lines, [first, ...rest]: Lines) => {
    const last = lines[lines.length - 1];
    if (last && first) {
      // Text that starts after a newline belongs to the line it is written on.
      if (last.text === "") last.line = first.line;
      last.text += first.text;
    } else if (first) lines.push(first);
    lines.push(...rest);
    return lines;
  };
  // The literal source from `start` to `end`, escapes decoded; a newline starts a line.
  const decode = (start: number, end: number): Lines => {
    let line = lineAt(start);
    let current = { line, text: "" };
    const lines: Lines = [current];
    const startLine = () => {
      current = { line, text: "" };
      lines.push(current);
    };
    for (let i = start; i < end; i++) {
      let char = source[i] ?? "";
      if (char === "\\") {
        char = source[++i] ?? "";
        if (char === "\r" && source[i + 1] === "\n") i++;
        if (char === "\n" || char === "\r") {
          line++;
          continue;
        }
        CODE_POINT_ESCAPE.lastIndex = i;
        const code = CODE_POINT_ESCAPE.exec(source);
        if (code) {
          char = String.fromCodePoint(Number.parseInt(code[1] ?? code[2] ?? code[3] ?? "", 16));
          i += code[0].length - 1;
        } else char = ESCAPES[char] ?? char;
        if (char === "\n") startLine();
        else current.text += char;
      } else if (char === "\n") {
        line++;
        startLine();
      } else if (char !== "\r") current.text += char;
    }
    return lines;
  };
  const render = (node: ts.Node, fill: Fill): Lines => {
    if (!isText(node)) return fill(node);
    if (isLines(node)) return node.elements.flatMap((element) => render(element, fill));
    if (ts.isParenthesizedExpression(node)) return render(node.expression, fill);
    if (ts.isBinaryExpression(node)) return join(render(node.left, fill), render(node.right, fill));
    if (!ts.isTemplateExpression(node)) return decode(node.getStart(file) + 1, node.end - 1);
    const lines = decode(node.head.getStart(file) + 1, node.head.end - 2);
    for (const span of node.templateSpans) {
      join(lines, fill(span.expression));
      const close = ts.isTemplateTail(span.literal) ? 1 : 2;
      join(lines, decode(span.literal.getStart(file) + 1, span.literal.end - close));
    }
    return lines;
  };
  const asX: Fill = (hole) => [{ line: lineAt(hole.getStart(file)), text: "X" }];
  // Each fill puts one text a hole holds, or one rendering of it, in one hole: filling every hole at once
  // multiplies the renderings, so a line that two holes build together is out of reach.
  function* fills(of: ReadonlyArray<ts.Node>): Generator<Fill> {
    for (const hole of of)
      for (const held of outermostTexts(hole))
        for (const inner of [asX, ...fills(holes(held))])
          yield (node) => (node === hole ? render(held, inner) : asX(node));
  }
  return outermostTexts(file).flatMap((text) =>
    [asX, ...fills(holes(text))].map((fill) => render(text, fill)),
  );
}

// CommonMark's info string holds no backtick, so a line that goes on after one is prose with a code span.
const FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*(?:([^\s`]+)(?:\s[^`]*)?)?$/u;

interface Fence {
  readonly marker: string;
  readonly shells: ReadonlyArray<Shell>;
}

/**
 * A rendered prompt's lines as spans: a fence's code runs in its language's shell and joins by that shell's
 * marks; prose may run in either, joins only by a POSIX `\`, since a backtick that ends a prose line closes a
 * code span, and splits at its code spans (promptCommands).
 */
function renderedSpans(lines: ReadonlyArray<TextLine>): ReadonlyArray<Span> {
  const blocks: Array<{ readonly fence: Fence | undefined; readonly lines: Array<TextLine> }> = [];
  let fence: Fence | undefined;
  for (const { line, text } of lines) {
    const mark = FENCE.exec(text);
    const marker = mark?.[1] ?? "";
    const closes =
      fence !== undefined &&
      !mark?.[2] &&
      marker[0] === fence.marker[0] &&
      marker.length >= fence.marker.length;
    const code = closes ? undefined : fence;
    if (closes) fence = undefined;
    else if (!fence && mark) fence = { marker, shells: shellsOf(mark[2]) };
    const block = blocks[blocks.length - 1];
    if (block && block.fence === code) block.lines.push({ line, text });
    else blocks.push({ fence: code, lines: [{ line, text }] });
  }
  return blocks.flatMap((block) =>
    block.fence
      ? shellLines(block.lines, block.fence.shells)
      : shellLines(block.lines, EITHER_SHELL, ["posix"]).flatMap(promptCommands),
  );
}

const promptSpans = (source: string) => renderedLines(source).map(renderedSpans);

/** Each hit once, however many of a file's renderings show it. */
function renderingHits(renderings: ReadonlyArray<ReadonlyArray<Span>>) {
  const seen = new Set<string>();
  return renderings
    .flatMap((lines) => ruleHits(lines))
    .filter((hit) => {
      const key = `${hit.line}\0${hit.rule}\0${hit.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function trackedInputs(): ReadonlyArray<{
  readonly file: string;
  readonly groups: ReadonlyArray<ReadonlyArray<Span>>;
}> {
  const listed = NodeChildProcess.execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...INPUTS.map((glob) => `:(glob)${glob}`),
      ...NOT_INSTRUCTIONS.map((glob) => `:(glob,exclude)${glob}`),
    ],
    { cwd: root, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES, timeout: 60_000 },
  );
  return listed
    .split("\0")
    .filter(Boolean)
    .flatMap((file) => {
      const full = NodePath.join(root, file);
      // A sparse checkout leaves some tracked files out of the tree.
      if (!NodeFS.existsSync(full)) return [];
      const text = NodeFS.readFileSync(full, "utf8");
      return [
        {
          file,
          groups: file.endsWith(".md") ? [commandSpans(text)] : promptSpans(text),
        },
      ];
    });
}

const flagged = (span: string) => freeTextArgvHits(`\`${span}\``).map((hit) => hit.rule);
const renderedHits = (source: string) => renderingHits(promptSpans(source));

describe("free text on the command line", () => {
  it("flags inline free text, trailing expansions and inline acp-mcp-call arguments", () => {
    expect(flagged(`node ~/.agents/tools/long-term-fix.mjs comment 5 --comment "done"`)).toEqual([
      "inline-free-text-flag",
    ]);
    expect(flagged(`incident.mjs record --error=boom`)).toEqual(["inline-free-text-flag"]);
    expect(flagged(`node tools/rca.mjs decide "$brief"`)).toEqual(["trailing-expansion"]);
    expect(flagged(`python3 - "$(cat brief.md)"`)).toEqual(["trailing-expansion"]);
    expect(flagged(`node tools/rca.mjs decide "$brief" >/tmp/out`)).toEqual(["trailing-expansion"]);
    expect(flagged(`node tools/rca.mjs decide "$brief" 2>&1`)).toEqual(["trailing-expansion"]);
    expect(flagged(`node tools/rca.mjs decide "$brief" <<<"$x"`)).toEqual(["trailing-expansion"]);
    expect(flagged(`node tools/rca.mjs decide "$brief" # send`)).toEqual(["trailing-expansion"]);
    expect(flagged(`node s "$x" *>&1`)).toEqual(["trailing-expansion"]);
    for (const trailing of [
      `node --no-warnings tools/rca.mjs decide "$brief"`,
      `node --experimental-strip-types scripts/foo.ts "$brief"`,
      `node -e 'console.log(process.argv[1])' "$brief"`,
      `node - "$brief"`,
      `node tools/rca.mjs < /dev/null "$brief"`,
      `node tools/rca.mjs 2>&1 "$brief"`,
      `bash -e script.sh "$brief"`,
      `python3 -u script.py "$brief"`,
    ])
      expect(flagged(trailing), trailing).toEqual(["trailing-expansion"]);
    for (const inline of [
      `acp-mcp-call "delegate_task" '{"task":"x"}'`,
      `acp-mcp-call delegate_task '{"prompt":"x"}'`,
      `acp-mcp-call delegate_task - '{"prompt":"x"}'`,
      `& $env:T3_ACP_MCP_CALL delegate_task '{}'`,
      `"$T3_ACP_MCP_CALL" delegate_task '{}'`,
      `acp-mcp-call <tool> '{"task":"x"}'`,
      `& \${env:T3_ACP_MCP_CALL} delegate_task '{}'`,
      `& $ENV:t3_acp_mcp_call delegate_task '{}'`,
      `& 'C:\\t3\\acp-mcp-call.cmd' delegate_task '{}'`,
      `acp-mcp-call delegate_task @args.json`,
      `acp-mcp-call "$tool" '{"task":"x"}'`,
      `acp-mcp-call \${tool} "$json"`,
      `& $env:T3_ACP_MCP_CALL $tool '{"task":"x"}'`,
      `res=$(acp-mcp-call delegate_task '{"task":"x"}')`,
      `res="$(acp-mcp-call delegate_task '{"task":"x"}')"`,
      `echo $(acp-mcp-call delegate_task '{"task":"x"}')`,
      `out="$(case "$x" in a) acp-mcp-call delegate_task "$json";; esac)"`,
    ])
      expect(flagged(inline), inline).toEqual(["inline-acp-arguments"]);
  });

  it.each([
    `node --eval='console.log(1)' "$brief"`,
    `python3 -c'print(1)' "$brief"`,
    `bash -s "$brief" < script.sh`,
    `node s foo>/dev/null "$brief"`,
    `node s foo</dev/null "$brief"`,
    `node s "arg">/tmp/out "$brief"`,
    `echo don't; node tools/rca.mjs decide "$brief"`,
    `out=$(node tools/rca.mjs decide "$brief")`,
    `out="$(node tools/rca.mjs decide "$brief")"`,
    `node s "$(node tools/rca.mjs decide "$brief")" other`,
    `node s "$(echo "(")" "$brief"`,
    `node s $(echo '(') "$brief"`,
    `node s "$(echo "a)b")" "$brief"`,
    `node s "$(echo "a)b")"`,
    `node s "\${foo:-"bar baz"}"`,
    `node s <(cat foo) "$brief"`,
    `node s >(tee log) "$brief"`,
    `python3 -c'import sys; print(sys.argv)' -W "$brief"`,
    `python3 -c'import sys; print(sys.argv)' -X "$brief"`,
    `python3 -mmytool -W "$brief"`,
    `node s "$brief" <in>out`,
    `node s "\${foo:-\${bar}}"`,
    `node s "\${foo:-"a}b"}"`,
    `node s "\${foo:-$(echo '}')}"`,
    `node s \${foo:-\${bar}}`,
    `out="$(case "$x" in a) node tools/rca.mjs decide "$brief";; esac)"`,
    `node s $(case "$x" in a) echo 1;; esac) "$brief"`,
    `node s "$brief" <in>"$out"`,
    `node s "$Env:BRIEF"`,
  ])("flags %s, whose last argument is an expansion", (span) => {
    expect(flagged(span)).toEqual(["trailing-expansion"]);
  });

  it.each([
    `long-term-fix.mjs comment 5 --comment-file F`,
    `long-term-fix.mjs comment 5 --comment - < F`,
    `[--comment-file F | --comment -]`,
    `(--reason-file F | --reason -)`,
    `az rest --body @file`,
    `sh -c "$cmd"`,
    `acp-mcp-call delegate_task -`,
    `acp-mcp-call delegate_task - <<'T3_ARGS'`,
    `acp-mcp-call delegate_task -<<'T3_ARGS'`,
    `'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -`,
    `acp-mcp-call <tool> -`,
    `acp-mcp-call delegate_task - >/tmp/out`,
    `acp-mcp-call delegate_task - 2>&1 <<'T3_ARGS'`,
    `acp-mcp-call delegate_task - *>&1`,
    `acp-mcp-call delegate_task - # the JSON follows`,
    `(acp-mcp-call delegate_task - )`,
    `{ '{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities - }`,
    `[ acp-mcp-call delegate_task - ]`,
    `node tools/rca.mjs decide --input-file "$brief"`,
    `node -e "$code"`,
    `node --input-type=module -e "$code"`,
    `bash -c "$cmd"`,
    `acp-mcp-call "$tool" -`,
    `& $env:T3_ACP_MCP_CALL $tool -`,
    `node --input-type module -e "$code"`,
    `node --import ./hook.mjs -e "$code"`,
    `node -pe "$code"`,
    `bash -o pipefail -c "$cmd"`,
    `bash -ec "$cmd"`,
    `node s "$x" &>/tmp/out other`,
    `node --env-file-if-exists vars -e "$code"`,
    `node --disable-warning ExperimentalWarning -e "$code"`,
    `node --redirect-warnings log -e "$code"`,
    `acp-mcp-call delegate_task - <in>out`,
    `node s "\${dir}/\${file}"`,
    `acp-mcp-call delegate_task - <in>"$out"`,
    `node s <(cat brief.md)`,
  ])("passes %s, which carries no inline free text", (span) => {
    expect(flagged(span)).toEqual([]);
  });

  // A redirect that two ways of reading match backtracks twice or more per redirect, and a lookbehind
  // tried at every blank of a long run scans the run again each time.
  it.each([
    [
      "redirects whose target digits could be a descriptor",
      `node s "$x"${">a11111111".repeat(9)} word`,
    ],
    [
      "tab-stripping heredocs with no blank before the delimiter",
      `node s "$x"${"<<-a".repeat(26)} word`,
    ],
    ["input redirects from files that start with -", `node s "$x"${"<-a".repeat(26)} word`],
    ["a long run of blanks", `node s "$x"${" ".repeat(32_000)}word`],
    ["options before the script", `node${" -a".repeat(4000)} s "$x" word`],
    ["redirects between arguments", `node s${" 2>a".repeat(4000)} "$x" word`],
    ["backticks between arguments", `node s${" `a".repeat(4001)} "$x" word`],
    ["nested substitutions", `node s ${"$(".repeat(4000)}x "$x" word`],
    ["unclosed quotes in parameter expansions", `node s ${'"${'.repeat(3000)} "$x" word`],
    ["unclosed single quotes", `node s "$x" ${"'a ".repeat(8000)}word`],
    ["PowerShell braced variables nothing closes", `node s "$x" ${"${a ".repeat(8000)}word`],
    ["PowerShell parentheses nothing closes", `node s ${"(a ".repeat(8000)}"$x" word`],
    ["case patterns in a substitution", `echo $(${"case a in b) ".repeat(4000)}"$x" word`],
    ["nested PowerShell parentheses holding words", `node s ${'("" '.repeat(8000)}"$x" word`],
    [
      "closed nested PowerShell parentheses",
      `node s ${'("" '.repeat(4000)}${")".repeat(4000)} word`,
    ],
    ["nested PowerShell array subexpressions", `node s ${'@("" '.repeat(4000)}"$x" word`],
    [
      "closed nested substitutions holding words",
      `node s ${'$("" '.repeat(4000)}${")".repeat(4000)} word`,
    ],
  ])("checks a span with %s in linear time", (_, span) => {
    const cpuBefore = process.cpuUsage();

    const hits = ruleHits([{ line: 1, text: span, shells: EITHER_SHELL }]);

    const cpu = process.cpuUsage(cpuBefore);
    expect(hits).toEqual([]);
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(250);
  });

  it("reads a long run of unfinished HTML tags in linear time", () => {
    const markdown = `<pre>${"<code ".repeat(10_000)}</pre>`;
    const cpuBefore = process.cpuUsage();

    const hits = freeTextArgvHits(markdown);

    const cpu = process.cpuUsage(cpuBefore);
    expect(hits.map((hit) => hit.rule)).toEqual(["html-code-element"]);
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(250);
  });

  it("reads a TypeScript fence marker followed by a long run of blanks in linear time", () => {
    const source = `export const P = "\`\`\`${" ".repeat(40_000)}\`";`;
    const cpuBefore = process.cpuUsage();

    const hits = renderedHits(source);

    const cpu = process.cpuUsage(cpuBefore);
    expect(hits).toEqual([]);
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(250);
  });

  it("reads a TypeScript line of unclosed backtick runs in linear time", () => {
    const line = Array.from({ length: 1500 }, (_, i) => "`".repeat(i + 1)).join(" x ");
    const cpuBefore = process.cpuUsage();

    const commands = promptCommands({ line: 1, text: line, shells: EITHER_SHELL });

    const cpu = process.cpuUsage(cpuBefore);
    expect(commands).toHaveLength(1);
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(250);
  });

  it.each([
    [
      "a code span that wraps onto the next line",
      'Run `node ~/.agents/tools/long-term-fix.mjs comment 5\n--comment "done"` when finished.',
      [[1, "inline-free-text-flag"]],
    ],
    [
      "a code span after one that wraps",
      "Run `cmd\n--ok`, then `acp-mcp-call delegate_task '{}'`.",
      [[2, "inline-acp-arguments"]],
    ],
    [
      "prose after a code span that wraps",
      "Run `cmd\n--ok` (never pass --comment inline) and `acp-mcp-call delegate_task -`.",
      [],
    ],
    [
      "a code span after an unclosed run of backticks",
      "Close a fence with ``` and run `acp-mcp-call delegate_task '{}'`.",
      [[1, "inline-acp-arguments"]],
    ],
    [
      "prose after an unclosed run of backticks",
      "Do not use ``` (never pass --comment inline); instead run `acp-mcp-call delegate_task -`.",
      [],
    ],
    [
      "a fence in a list item",
      "- Run:\n\n  ```sh\n  acp-mcp-call delegate_task '{}'\n  ```",
      [[4, "inline-acp-arguments"]],
    ],
    [
      "an indented code block",
      "Run:\n\n    acp-mcp-call delegate_task '{}'",
      [[3, "inline-acp-arguments"]],
    ],
    [
      "a command substitution after a free-text flag",
      "```sh\nnode t.mjs comment 5 --comment `cat /tmp/comment.txt`\n```",
      [
        [2, "inline-free-text-flag"],
        [2, "trailing-expansion"],
      ],
    ],
    [
      "a code span whose next line starts with a block tag name",
      'Run `node tools/rca.mjs decide\n<dir> "$brief"` now.',
      [[1, "trailing-expansion"]],
    ],
    [
      "an HTML code element, which it refuses to read",
      "<pre><code>echo start\nacp-mcp-call delegate_task '{}'\n</code></pre>",
      [
        [1, "html-code-element"],
        [1, "html-code-element"],
      ],
    ],
    [
      "an HTML code element holding a blank line",
      "<pre>\necho start\n\nacp-mcp-call delegate_task '{}'\n</pre>",
      [[1, "html-code-element"]],
    ],
    [
      "an HTML code element holding a shell comment",
      "Run:\n<code>\n# send\nacp-mcp-call delegate_task '{}'\n</code>",
      [[2, "html-code-element"]],
    ],
    [
      "a self-closing HTML code tag",
      "<code/> (never pass --comment inline)",
      [[1, "html-code-element"]],
    ],
    [
      "an HTML code element with entities",
      "<code>node tools/rca.mjs decide &quot;$brief&quot;</code>",
      [[1, "html-code-element"]],
    ],
    ["an HTML tag inside a code span", "Write `<code>` or `<pre>` for a value.", []],
    [
      "a code span in an HTML details element",
      "<details>\n`acp-mcp-call delegate_task '{}'`\n</details>",
      [[2, "inline-acp-arguments"]],
    ],
    [
      "a fence in an HTML details element",
      "<details>\n<summary>Example</summary>\n```sh\nacp-mcp-call delegate_task '{}'\n```\n</details>",
      [[4, "inline-acp-arguments"]],
    ],
    [
      "a code span in an HTML summary element",
      "<details>\n<summary>Run `acp-mcp-call delegate_task '{}'`</summary>\n</details>",
      [[2, "inline-acp-arguments"]],
    ],
    [
      "a code span in an HTML div element",
      '<div>\nRun `node t.mjs --comment "done"`\n</div>',
      [[2, "inline-free-text-flag"]],
    ],
    [
      "a code span wrapped onto a placeholder in a list item",
      "1. Run `node t.mjs --comment\n   <dir>` now.",
      [[1, "inline-free-text-flag"]],
    ],
    [
      "a trailing expansion before a pipe escaped in a table cell",
      '| Step | Cmd |\n| --- | --- |\n| Run | `node tools/rca.mjs decide "$brief" \\| tee out.log` |',
      [[3, "trailing-expansion"]],
    ],
    [
      "a pipe escaped in a table cell",
      "| Step | Command |\n| --- | --- |\n| run | `acp-mcp-call delegate_task - \\| jq .` |",
      [],
    ],
    [
      "an indented code block before a blank indented line",
      "Run:\n\n    acp-mcp-call delegate_task '{}'\n    \nDone.",
      [[3, "inline-acp-arguments"]],
    ],
  ])("reads Markdown as CommonMark does: %s", (_, markdown, hits) => {
    expect(freeTextArgvHits(markdown).map((hit) => [hit.line, hit.rule])).toEqual(hits);
  });

  it.each([
    ["before the last argument", 'node a.mjs `which x` "$brief"', [[2, "trailing-expansion"]]],
    [
      "as the last argument",
      "node tools/rca.mjs decide `cat brief.txt`",
      [[2, "trailing-expansion"]],
    ],
    ["as the code of -e", "node -e `cat code.js`", []],
    ["in an assignment", 'out=`node tools/rca.mjs decide "$brief"`', [[2, "trailing-expansion"]]],
    [
      "holding acp-mcp-call",
      'res=`acp-mcp-call delegate_task \'{"task":"x"}\'`',
      [[2, "inline-acp-arguments"]],
    ],
    [
      "in a double-quoted string, with its quotes escaped",
      'out="`node tools/rca.mjs decide \\"$brief\\"`"',
      [[2, "trailing-expansion"]],
    ],
    [
      "in a double-quoted string, with a # in its escaped quotes",
      'out="`node tools/rca.mjs decide \\"a # b\\" \\"$brief\\"`"',
      [[2, "trailing-expansion"]],
    ],
    [
      "in a double-quoted string, with a ; in its escaped quotes",
      'out="`node tools/rca.mjs decide \\"a; b\\" \\"$brief\\"`"',
      [[2, "trailing-expansion"]],
    ],
    [
      "in a double-quoted string, with a parameter expansion in its escaped quotes",
      `out="\`node s \\"\${x:-don't}\\" 'a' \\"$brief\\"\`"`,
      [[2, "trailing-expansion"]],
    ],
  ])("reads a backtick command substitution in a fenced command %s", (_, command, hits) => {
    const fence = ["```sh", command, "```"].join("\n");
    expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual(hits);
  });

  it.each([
    [
      "before acp-mcp-call's arguments",
      `echo "\${x:-don't}"; acp-mcp-call delegate_task '{"task":"x"}'`,
      [[2, "inline-acp-arguments"]],
    ],
    ["before the last argument", `node s "\${x:-don't}" 'a' "$brief"`, [[2, "trailing-expansion"]]],
  ])(
    "reads a single quote in a double-quoted parameter expansion as a character %s",
    (_, command, hits) => {
      const fence = ["```sh", command, "```"].join("\n");
      expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual(hits);
    },
  );

  it.each([
    [
      "before acp-mcp-call's arguments",
      `echo "\${x#'"'}"; acp-mcp-call delegate_task '{"task":"x"}'`,
      [[2, "inline-acp-arguments"]],
    ],
    ["before the last argument", `node s "\${x#'"'}" "$brief"`, [[2, "trailing-expansion"]]],
    ["holding a brace in a prefix pattern", `node s "\${x#'}'}"`, [[2, "trailing-expansion"]]],
    ["holding a brace in a suffix pattern", `node s "\${x%%'}'}"`, [[2, "trailing-expansion"]]],
    ["holding a brace in a replaced pattern", `node s "\${x/'}'/a}"`, [[2, "trailing-expansion"]]],
    ["of a length", `node s "\${#x}" "$brief"`, [[2, "trailing-expansion"]]],
  ])(
    "reads a single quote in a double-quoted parameter pattern as a quote %s",
    (_, command, hits) => {
      const fence = ["```sh", command, "```"].join("\n");
      expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual(hits);
    },
  );

  it.each([
    ["with no patterns", `node s $(case "$x" in esac) "$brief"`, [[2, "trailing-expansion"]]],
    [
      "after then",
      `out="$(if true; then case "$x" in a) acp-mcp-call delegate_task '{"task":"x"}';; esac; fi)"`,
      [[2, "inline-acp-arguments"]],
    ],
    [
      "after then, before the last argument",
      `node s $(if true; then case "$x" in a) echo 1;; esac; fi) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "after do",
      `node s $(for f in a; do case "$f" in a) echo 1;; esac; done) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "after else",
      `node s $(if false; then :; else case "$x" in a) echo 1;; esac; fi) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    ["after !", `node s $(! case "$x" in a) false;; esac) "$brief"`, [[2, "trailing-expansion"]]],
    [
      "in a subshell",
      `out="$( (case "$x" in a) echo 1;; esac); acp-mcp-call delegate_task '{}')"`,
      [[2, "inline-acp-arguments"]],
    ],
    [
      "in a subshell, before the last argument",
      `out="$( (case "$x" in a) echo 1;; esac); node tools/rca.mjs decide "$brief")"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "with case as a pattern",
      `node s $(case "$x" in a|case) echo 1;; esac) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "with esac as a pattern",
      `out="$(case "$x" in a|esac) echo 1;; b) acp-mcp-call delegate_task '{}';; esac)"`,
      [[2, "inline-acp-arguments"]],
    ],
    [
      "with patterns that fall through",
      `node s $(case "$x" in a) echo 1;& b) echo 2;;& *) echo 3;; esac) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "with a parenthesized pattern",
      `node s $(case "$x" in (a) echo 1;; esac) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "inside another case",
      `node s $(case "$x" in a) case "$y" in b) echo 1;; esac;; esac) "$brief"`,
      [[2, "trailing-expansion"]],
    ],
  ])("reads a case command in a substitution %s", (_, command, hits) => {
    const fence = ["```sh", command, "```"].join("\n");
    expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual(hits);
  });

  it.each([
    [
      "a POSIX line continuation",
      [
        "```sh",
        `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" acp-mcp-call delegate_task - \\`,
        "  <<'T3_ARGS'",
        "{}",
        "T3_ARGS",
        "```",
      ],
      [],
    ],
    [
      "a PowerShell line continuation",
      [
        "```powershell",
        "'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities - `",
        "  *>&1",
        "```",
      ],
      [],
    ],
    [
      "arguments on the continued line",
      ["```sh", "acp-mcp-call delegate_task - \\", `  '{"task":"x"}'`, "```"],
      [[2, "inline-acp-arguments"]],
    ],
    [
      "a POSIX line continuation inside a word",
      ["```sh", "acp-mcp-\\", "call delegate_task '{}'", "```"],
      [[2, "inline-acp-arguments"]],
    ],
    [
      "a POSIX line continuation after a flag's equals sign",
      ["```sh", "node t.mjs comment 5 --comment=\\", '"long"', "```"],
      [[2, "inline-free-text-flag"]],
    ],
    [
      "a POSIX line continuation inside a flag's name",
      ["```sh", "node t.mjs comment 5 --comment\\", "-file F", "```"],
      [],
    ],
    [
      "a PowerShell line continuation after an escaped character",
      ["```powershell", 'node tools/rca.mjs decide --title "x`ty" `', '  "$brief"', "```"],
      [[2, "trailing-expansion"]],
    ],
    [
      "a POSIX line continuation after an escaped backslash",
      ["```sh", "node tools/rca.mjs decide \\\\\\", '  "$brief"', "```"],
      [[2, "trailing-expansion"]],
    ],
  ])("reads a command continued with %s as one line", (_, fence, hits) => {
    expect(freeTextArgvHits(fence.join("\n")).map((hit) => [hit.line, hit.rule])).toEqual(hits);
  });

  it.each([
    [
      "in a PowerShell fence",
      '```powershell\nnode tools/rca.mjs decide --a "1`t2" "$brief"; echo "3`n4"\n```',
      [[2, "trailing-expansion"]],
    ],
    [
      "before an escaped quote in a PowerShell fence",
      '```powershell\nnode tools/rca.mjs decide "x`"y" "$brief"\n```',
      [[2, "trailing-expansion"]],
    ],
    [
      "in a code span, which either shell may run",
      'Run ``node tools/rca.mjs decide "x`"y" "$brief"`` now.',
      [[1, "trailing-expansion"]],
    ],
  ])("reads PowerShell's backtick escapes in a string %s", (_, markdown, hits) => {
    expect(freeTextArgvHits(markdown).map((hit) => [hit.line, hit.rule])).toEqual(hits);
  });

  it.each([
    [
      "holding acp-mcp-call's arguments",
      "& $env:T3_ACP_MCP_CALL delegate_task (ConvertTo-Json @{task='x'})",
      [[2, "inline-acp-arguments"]],
    ],
    [
      "before the last argument",
      'node tools/rca.mjs decide (Get-Item f).Name "$brief"',
      [[2, "trailing-expansion"]],
    ],
    [
      "as an array before the last argument",
      `node tools/rca.mjs decide @('a') "$brief"`,
      [[2, "trailing-expansion"]],
    ],
    [
      "as the last argument",
      "node tools/rca.mjs decide (Get-Content -Raw brief.md)",
      [[2, "trailing-expansion"]],
    ],
    [
      "piped to a call that reads stdin",
      "(Get-Content -Raw args.json) | & $env:T3_ACP_MCP_CALL delegate_task -",
      [],
    ],
  ])("reads a parenthesized PowerShell expression %s", (_, command, hits) => {
    const fence = ["```powershell", command, "```"].join("\n");
    expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual(hits);
  });

  it.each([
    [
      "a backtick command substitution",
      'export const P = ["```sh", "node tools/rca.mjs decide `cat brief.txt`", "```"].join("\\n");',
      ["trailing-expansion"],
    ],
    [
      "PowerShell escapes before the last argument",
      'export const P = ["```powershell", \'node tools/rca.mjs decide --a "1`t2" "$brief"; echo "3`n4"\', "```"].join("\\n");',
      ["trailing-expansion"],
    ],
    [
      "PowerShell escapes around acp-mcp-call arguments",
      'export const P = ["```powershell", "Write-Host \\"a`tb\\"; acp-mcp-call delegate_task \'{}\'; Write-Host \\"c`nd\\"", "```"].join("\\n");',
      ["inline-acp-arguments"],
    ],
  ])("reads a TypeScript fence's lines as code, without code spans: %s", (_, source, rules) => {
    expect(renderedHits(source).map((hit) => hit.rule)).toEqual(rules);
  });

  it.each([
    [
      "an escaped character in a PowerShell fence",
      'export const P = ["```powershell", \'node tools/rca.mjs decide --title "x`ty" `\', \'  "$brief"\', "```"].join("\\n");',
    ],
    [
      "a code span continued with a backslash",
      "export const P = ['Run `node s \\\\', '\"$brief\" `', 'when finished.'].join(\"\\n\");",
    ],
  ])("reads a TypeScript command continued after %s as one line", (_, source) => {
    expect(renderedHits(source).map((hit) => hit.rule)).toEqual(["trailing-expansion"]);
  });

  it("reads a TypeScript command continued onto the next line as one line", () => {
    const source =
      'export const P = ["```sh", "acp-mcp-call delegate_task - \\\\", "  <<\'T3_ARGS\'", "```"].join("\\n");';
    expect(renderedHits(source)).toEqual([]);
  });

  it("reads three backticks that close on their line as a code span, not a fence", () => {
    const markdown = "```acp-mcp-call delegate_task '{}'```\nNever pass --comment inline.";
    expect(freeTextArgvHits(markdown).map((hit) => [hit.line, hit.rule])).toEqual([
      [1, "inline-acp-arguments"],
    ]);
  });

  it("reads every fenced line as a command, heredoc bodies included", () => {
    const fence = [
      "```sh",
      "node t.mjs - <<'T3-ARGS'",
      "--comment inline is stdin here",
      "T3-ARGS",
      "node t.mjs - <<\\EOF",
      "--comment also stdin",
      "EOF",
      "cat <<< hello",
      "acp-mcp-call delegate_task '{}'",
      "```",
    ].join("\n");
    expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual([
      [3, "inline-free-text-flag"],
      [6, "inline-free-text-flag"],
      [9, "inline-acp-arguments"],
    ]);
  });

  it.each([
    ["arithmetic", "echo $((1 << 4))"],
    ["a quoted operator", `echo "<<EOF"`],
    ["a here-string", "cat <<<EOF"],
  ])("reads the lines after %s that looks like a heredoc", (_, line) => {
    const fence = ["```sh", line, "acp-mcp-call delegate_task '{}'", "```"].join("\n");
    expect(freeTextArgvHits(fence).map((hit) => [hit.line, hit.rule])).toEqual([
      [3, "inline-acp-arguments"],
    ]);
  });

  it.each([
    ["a template literal", "const A = `Run \\`acp-mcp-call delegate_task '{}'\\` now.`;"],
    ["a string literal", `const B = "Run \`acp-mcp-call delegate_task '{}'\` now.";`],
    [
      "a string after a regex in an interpolation",
      "const a = `${/`/.test(x)}`;\nconst b = \"Run `acp-mcp-call delegate_task '{}'`\";",
    ],
    [
      "a string after a regex that follows return",
      "function f() {\n  return /[<>`]/g;\n}\nconst b = \"Run `acp-mcp-call delegate_task '{}'`\";",
    ],
    [
      "a string after a division",
      "let a = 1;\nconst c = a++ / 2 + \"Run `acp-mcp-call delegate_task '{}'`\";",
    ],
    [
      "a string in an interpolation",
      'const t = `${cond ? "Run `acp-mcp-call delegate_task \'{}\'`" : ""}`;',
    ],
    [
      "a fence written with newline escapes",
      "const s = \"```sh\\nacp-mcp-call delegate_task '{}'\\n```\";",
    ],
    [
      "a fence built from array elements on one line",
      'const s = ["```sh", "acp-mcp-call delegate_task \'{}\'", "```"].join("\\n");',
    ],
    [
      "a command split by a + at a line end",
      'const s = "Run `acp-mcp-call " +\n  "delegate_task \'{}\'`";',
    ],
    [
      "a command split by a + inside a word",
      'const s = "Run `acp-mcp-" + "call delegate_task \'{}\'`";',
    ],
    [
      "a string interpolated into a fence",
      'const s = `\\`\\`\\`sh\\n${cond ? "acp-mcp-call delegate_task \'{}\'" : ""}\\n\\`\\`\\``;',
    ],
    [
      "a string interpolated into a code span",
      'const s = `Run \\`${cond ? "acp-mcp-call delegate_task \'{}\'" : ""}\\``;',
    ],
  ])("reads %s as the text it renders", (_, source) => {
    expect(renderedHits(source).map((hit) => hit.rule)).toEqual(["inline-acp-arguments"]);
  });

  it.each([
    [
      "a fence after a lone fence literal elsewhere in the file",
      "const hasFence = text.includes(\"```\");\nexport const PROMPT = `\n\\`\\`\\`\nacp-mcp-call delegate_task '{}'\n\\`\\`\\`\n`;",
      [4],
    ],
    [
      "a fence built from array elements in an interpolation",
      'const s = `Run:\\n${["```sh", "acp-mcp-call delegate_task \'{}\'", "```"].join("\\n")}`;',
      [1],
    ],
    [
      "a fence joined with + from a line that starts with the operand",
      '// L1\nconst s =\n  "```sh\\n" +\n  "acp-mcp-call delegate_task \'{}\'\\n" +\n  "```";',
      [4],
    ],
    [
      "a fence whose command is interpolated on a later line",
      "const s = `\\`\\`\\`sh\n${\n  \"acp-mcp-call delegate_task '{}'\"\n}\n\\`\\`\\``;",
      [3],
    ],
  ])("reads each string expression on its own: %s", (_, source, lines) => {
    expect(renderedHits(source).map((hit) => hit.line)).toEqual(lines);
  });

  it.each([
    [
      "a fence built across consts",
      'const open = "```sh";\nconst cmd = "acp-mcp-call delegate_task \'{}\'";\nexport const P = [open, cmd, "```"].join("\\n");',
      [2],
    ],
    [
      "a fence built with concat",
      'export const P = "```sh\\n".concat("acp-mcp-call delegate_task \'{}\'\\n", "```");',
      [1],
    ],
    [
      "a fence built with push",
      'const lines = ["```sh"];\nlines.push("acp-mcp-call delegate_task \'{}\'");\nlines.push("```");',
      [2],
    ],
    [
      "a fence and its command in separate conditionals",
      'export const P = [a ? "```sh" : "", b ? "acp-mcp-call delegate_task \'{}\'" : "", "```"].join("\\n");',
      [1],
    ],
    ["prose", 'export const P = "Never pass --comment inline.";', [1]],
  ])("reads every line of a TypeScript string as a command: %s", (_, source, lines) => {
    expect(renderedHits(source).map((hit) => hit.line)).toEqual(lines);
  });

  it.each([
    ["a code span in prose", "export const P = 'Run `node tools/rca.mjs decide \"$brief\"` now.';"],
    ["a code span alone", "export const P = '`node tools/rca.mjs decide \"$brief\"`';"],
    [
      "a code span with a redirect",
      "export const P = 'Run `node tools/rca.mjs decide \"$brief\" >/tmp/out` now.';",
    ],
    ["python3 reading stdin", "export const P = 'Run `python3 - \"$(cat brief.md)\"` now.';"],
    ["a code span before a full stop", "export const P = 'Run `bash script.sh \"$brief\"`.';"],
    [
      "a code span inside a fenced command",
      'export const P = ["```sh", \'node a.mjs `which x` "$brief"\', "```"].join("\\n");',
    ],
    [
      "a code span after an unclosed run of backticks",
      "export const P = 'Close with ``` and run `node tools/rca.mjs decide \"$brief\"`';",
    ],
  ])("reads a command in or around a TypeScript code span: %s", (_, source) => {
    expect(renderedHits(source).map((hit) => hit.rule)).toEqual(["trailing-expansion"]);
  });

  it.each([
    ["a command", "export const P = 'Run `acp-mcp-call delegate_task - ` now.';"],
    ["a stdin dash", 'export const P = "Pass --comment `-` and the text on stdin.";'],
    ["a file form", 'export const P = "Pass --body `@body.json` to az rest.";'],
    ["a padded stdin dash", 'export const P = "Pass --comment ` - ` and the text on stdin.";'],
    ["a padded file form", 'export const P = "Pass --body ` @body.json ` to az rest.";'],
  ])("reads the prose around a TypeScript code span that holds %s apart from it", (_, source) => {
    expect(renderedHits(source)).toEqual([]);
  });

  it.each([
    [
      "a command",
      `export const P = ['Run \`node tools/rca.mjs decide "$brief" \`', "when finished."].join("\\n");`,
      ["trailing-expansion"],
    ],
    [
      "a stdin dash",
      `export const P = ['Run \`acp-mcp-call delegate_task - \`', "with the JSON on stdin."].join("\\n");`,
      [],
    ],
  ])(
    "reads a TypeScript code span that ends a line and holds %s apart from the next line",
    (_, source, rules) => {
      expect(renderedHits(source).map((hit) => hit.rule)).toEqual(rules);
    },
  );

  it("exempts a listed span only when nothing else on its line breaks a rule", () => {
    const span = "t3 workflow cancel <run> [--reason '<why>']";
    const at = { line: 1, shells: EITHER_SHELL, rule: "inline-free-text-flag" };
    const hit = { ...at, text: span };
    const extra = { ...at, text: `${span} --comment "x"` };
    const valueOf = { ...at, text: `cmd --comment=${span}` };
    expect([
      exemptionFor("docs/user/workflows.md", hit)?.span,
      exemptionFor("docs/user/workflows.md", extra),
      exemptionFor("docs/user/workflows.md", valueOf),
      exemptionFor("docs/other.md", hit),
    ]).toEqual([span, undefined, undefined, undefined]);
  });

  it("renders each TypeScript literal on the source line it starts at", () => {
    expect(renderedLines('// it\'s\nconst b = `a ${f("y")} \\`c\\``;')).toEqual([
      [{ line: 2, text: "a X `c`" }],
      [{ line: 2, text: "a y `c`" }],
    ]);
    expect(renderedLines('const a = "x", b = "y";\nconst c = "p" +\n  "q";')).toEqual([
      [{ line: 1, text: "x" }],
      [{ line: 1, text: "y" }],
      [{ line: 2, text: "pq" }],
    ]);
    expect(renderedLines('const r = /[`\'"]/g;\nconst s = "z";')).toEqual([
      [{ line: 2, text: "z" }],
    ]);
    const continued =
      'const t = `a ${f("x\\\n")}`;\nconst s = "Run `acp-mcp-call delegate_task \'{}\'`";';
    expect(renderedHits(continued).map((hit) => hit.line)).toEqual([3]);
  });

  it("finds none in the instructions agents follow", () => {
    const used = new Set<Exemption>();
    const hits: Array<string> = [];
    for (const { file, groups } of trackedInputs()) {
      for (const hit of renderingHits(groups)) {
        const exempt = exemptionFor(file, hit);
        if (exempt) used.add(exempt);
        else
          hits.push(
            `${file}:${hit.line} ${hit.rule}: ${FREE_TEXT_ARGV_RULES.find((rule) => rule.id === hit.rule)?.fix} (${hit.text.trim().slice(0, 120)})`,
          );
      }
    }
    expect(hits).toEqual([]);
    expect(
      EXEMPT.filter((entry) => !used.has(entry)),
      "an exemption that matches no span is stale: delete it",
    ).toEqual([]);
  });
});
