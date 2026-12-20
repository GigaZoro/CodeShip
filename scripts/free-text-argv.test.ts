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

interface Word {
  readonly text: string;
  readonly redirect: boolean;
}

const BLANK = /\s/u;
const ENDS_WORD = /[\s;&|()<>]/u;
const OPERATOR = /&&|\|\||;;|\|&|[;&|()]/y;
// A descriptor number or PowerShell's `*` right before the operator belongs to it, as `&` does to `&>`.
const REDIRECT = /(?:\d+|\*)?(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)|&>>?/y;
// Instructions write `<name>` for a value to fill in, which a shell would read as two redirects.
const PLACEHOLDER = /<[A-Za-z][^\s<>]*>/y;
// A bracket standing alone ends a command too, as in `[ cmd - ]` or a PowerShell `{ ... }` block.
const BRACKETS = new Set(["{", "}", "[", "]", "[[", "]]"]);

/**
 * The simple commands of a shell line, each word marked when it is a redirect's target. Quotes, `$(...)`,
 * `${...}` and backticks keep blanks and operators inside one word, and a quote nothing closes is a plain
 * character. Each search for a closing character starts past the last one found, so the read is linear.
 */
function shellCommands(line: string): ReadonlyArray<ReadonlyArray<Word>> {
  const closingParen = new Int32Array(line.length).fill(-1);
  const opens: Array<number> = [];
  for (let k = 0; k < line.length; k++) {
    if (line[k] === "(") opens.push(k);
    else if (line[k] === ")" && opens.length > 0) closingParen[opens.pop()!] = k;
  }
  const absent = new Set<string>();
  const next = (char: string, from: number) => {
    const at = absent.has(char) ? -1 : line.indexOf(char, from);
    if (at < 0) absent.add(char);
    return at;
  };
  const matchesAt = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.test(line);
  };
  const afterDoubleQuote = (open: number) => {
    if (!absent.has('"')) {
      for (let k = open + 1; k < line.length; k++) {
        const char = line[k];
        if (char === "\\") k++;
        else if (char === '"') return k + 1;
        else if (char === "`") k = Math.max(k, next("`", k + 1));
        else if (char === "$" && line[k + 1] === "(") k = Math.max(k, closingParen[k + 1]!);
      }
      absent.add('"');
    }
    return open + 1;
  };
  const wordEnd = (from: number) => {
    let j = from;
    while (j < line.length) {
      const char = line[j]!;
      if (char === "\\") j += 2;
      else if (char === "'" || char === "`") j = Math.max(j, next(char, j + 1)) + 1;
      else if (char === '"') j = afterDoubleQuote(j);
      else if (char === "$" && line[j + 1] === "(") j = Math.max(j, closingParen[j + 1]!) + 1;
      else if (char === "$" && line[j + 1] === "{") j = Math.max(j, next("}", j + 2)) + 1;
      else if (char === "<" && matchesAt(PLACEHOLDER, j)) j = PLACEHOLDER.lastIndex;
      else if (ENDS_WORD.test(char)) break;
      else j++;
    }
    return Math.min(j, line.length);
  };
  const commands: Array<Array<Word>> = [[]];
  const push = (text: string, redirect: boolean) =>
    commands[commands.length - 1]!.push({ text, redirect });
  const endCommand = () => {
    if (commands[commands.length - 1]!.length > 0) commands.push([]);
  };
  for (let i = 0; i < line.length;) {
    if (BLANK.test(line[i]!)) i++;
    else if (line[i] === "#") break;
    else if (!matchesAt(PLACEHOLDER, i) && matchesAt(REDIRECT, i)) {
      i = REDIRECT.lastIndex;
      while (i < line.length && BLANK.test(line[i]!)) i++;
      const end = wordEnd(i);
      if (end > i) push(line.slice(i, end), true);
      i = end;
    } else if (matchesAt(OPERATOR, i)) {
      i = OPERATOR.lastIndex;
      endCommand();
    } else {
      const end = Math.max(wordEnd(i), i + 1);
      const text = line.slice(i, end);
      if (BRACKETS.has(text)) endCommand();
      else push(text, false);
      i = end;
    }
  }
  return commands.filter((command) => command.length > 0);
}

const argumentsOf = (command: ReadonlyArray<Word>) =>
  command.filter((word) => !word.redirect).map((word) => word.text);

interface Interpreter {
  /** Short options whose value in the same word is the code, as in python's `-c'code'`. */
  readonly attachedCode: string;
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
  attachedCode: "",
  valued: "oO",
  stdinScript: "s",
  longCode: [],
  longValued: ["--rcfile", "--init-file"],
  plus: true,
};
const PYTHON: Interpreter = {
  attachedCode: "cm",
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
      attachedCode: "",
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
 * script, or the code of `-c` or `-e`, unless an option already holds the code or reads the script from stdin.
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
      if (interpreter.attachedCode.includes(option) && rest) {
        script = 0;
        break;
      }
      if (interpreter.valued.includes(option)) {
        if (!rest) i++;
        break;
      }
    }
  }
  return words.slice(i + script);
}

const EXPANSION = /^"?(?:\$\{[^}]*\}|\$\(.*\)|\$(?:env:)?[A-Za-z_]\w*|\$[\d@*#?$!-]|`[^`]*`)"?$/su;

function endsInExpansion(command: ReadonlyArray<Word>) {
  const words = argumentsOf(command);
  const at = words.findIndex((word) => INTERPRETERS.has(word));
  const interpreter = INTERPRETERS.get(words[at] ?? "");
  if (!interpreter) return false;
  const argv = interpreterArgv(interpreter, words.slice(at + 1));
  const last = argv[argv.length - 1];
  return (
    last !== undefined &&
    EXPANSION.test(last) &&
    !/^--[\w-]+-file$/u.test(argv[argv.length - 2] ?? "")
  );
}

// PowerShell variable names ignore case.
const ACP_MCP_CALL = /(?:\bacp-mcp-call(?:\.cmd)?|^\$\{?(?:env:)?T3_ACP_MCP_CALL\}?)$/iu;

/** acp-mcp-call reads its arguments only from stdin, so any word after the tool but a lone `-`, `@file` too, is inline. */
function passesAcpArguments(command: ReadonlyArray<Word>) {
  const words = argumentsOf(command);
  const at = words.findIndex((word) => ACP_MCP_CALL.test(word.replace(/["']/gu, "")));
  return at >= 0 && words.slice(at + 2).some((word) => word !== "-");
}

const FREE_TEXT_ARGV_RULES: ReadonlyArray<{
  readonly id: string;
  readonly fix: string;
  readonly hits: (text: string) => boolean;
}> = [
  {
    id: "inline-free-text-flag",
    fix: "pass the text with --<flag>-file F, or --<flag> - and the text on stdin",
    hits: (text) => INLINE_FREE_TEXT_FLAG.test(text),
  },
  {
    id: "trailing-expansion",
    fix: "pipe the expansion through stdin instead of passing it last to an interpreter script",
    hits: (text) => shellCommands(text).some(endsInExpansion),
  },
  {
    id: "inline-acp-arguments",
    fix: "end the acp-mcp-call with - and feed the tool's JSON arguments on stdin",
    hits: (text) => shellCommands(text).some(passesAcpArguments),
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
function exemptionFor(file: string, hit: { readonly rule: string; readonly text: string }) {
  const rule = FREE_TEXT_ARGV_RULES.find((candidate) => candidate.id === hit.rule);
  return EXEMPT.find(
    (entry) =>
      entry.file === file &&
      entry.rule === hit.rule &&
      hit.text.includes(entry.span) &&
      // A word, not a blank, stands in for the span, so a flag whose value it is still breaks the rule.
      !rule?.hits(hit.text.replace(entry.span, "X")),
  );
}

interface Span {
  readonly line: number;
  readonly text: string;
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
 * The line without its mark when it goes on on the next one: a POSIX `\` no backslash escapes, which the shell
 * drops with the newline, or a PowerShell backtick after a blank, which keeps the blank.
 */
function continued(text: string): string | undefined {
  let backslashes = 0;
  while (text[text.length - 1 - backslashes] === "\\") backslashes++;
  return backslashes % 2 === 1 || /[ \t]`$/u.test(text) ? text.slice(0, -1) : undefined;
}

/** In a prompt's Markdown a backtick that closes a code span ends the line; a code block has no code spans. */
const proseContinued = (text: string) =>
  text.endsWith("`") && codeSpans(text).at(-1)?.end === text.length ? undefined : continued(text);

function shellLines(
  lines: ReadonlyArray<Span>,
  continues: (text: string) => string | undefined,
): ReadonlyArray<Span> {
  const joined: Array<Span> = [];
  let open: Span | undefined;
  for (const span of lines) {
    const rest = continues(span.text);
    const current = {
      line: open?.line ?? span.line,
      text: (open?.text ?? "") + (rest ?? span.text),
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
type Point = NonNullable<MarkdownNode["position"]>["start"];
const HTML_CODE_TAG_SOURCE = String.raw`<(\/?)(?:pre|code)(?=[\s/>])[^>]*>`;
const HTML_CODE_TAG = new RegExp(`^${HTML_CODE_TAG_SOURCE}$`, "iu");
const HTML_CODE_TAGS = new RegExp(HTML_CODE_TAG_SOURCE, "giu");

/**
 * Inline code, every line of a code block and the text of an HTML `<pre>` or `<code>` element, as CommonMark
 * reads them. A heredoc body counts too: telling stdin from argv takes more of the shell's grammar than a lint
 * can read without misreading, and a false hit is only reworded.
 */
function commandSpans(text: string): ReadonlyArray<Span> {
  const spans: Array<Span> = [];
  const codeLines = (code: string, first: number) =>
    spans.push(
      ...shellLines(
        code.split(/\r?\n/u).map((line, i) => ({ line: first + i, text: line })),
        continued,
      ),
    );
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start;
    const line = start?.line ?? 1;
    if (node.type === "inlineCode") spans.push({ line, text: node.value.replace(/\r?\n/gu, " ") });
    else if (node.type === "code") {
      const at = start?.offset ?? 0;
      // A fenced block's code starts on the line after its opening fence; an indented block's on its own.
      const fenced = /^ {0,3}(?:`{3}|~{3})/u.test(text.slice(at, at + 6));
      codeLines(node.value, fenced ? line + 1 : line);
    } else if ("children" in node) visitChildren(node.children, node.position?.end);
  };
  // A nested tag, as `<code>` in `<pre>`, goes but its line breaks stay, so each line keeps its number.
  const elementLines = (open: Point, end: Point | undefined) =>
    codeLines(
      text
        .slice(open.offset, end?.offset)
        .replace(HTML_CODE_TAGS, (tag) => tag.replace(/[^\n]/gu, "")),
      open.line,
    );
  const visitChildren = (children: ReadonlyArray<MarkdownNode>, end: Point | undefined) => {
    let depth = 0;
    let open: Point | undefined;
    for (const child of children) {
      const tag = child.type === "html" ? HTML_CODE_TAG.exec(child.value) : null;
      if (!tag) {
        if (depth === 0) visit(child);
      } else if (!tag[1]) {
        if (depth++ === 0) open = child.position?.end;
      } else if (depth > 0 && --depth === 0 && open) elementLines(open, child.position?.start);
    }
    if (depth > 0 && open) elementLines(open, end);
  };
  visit(markdown.parse(text));
  return spans;
}

/**
 * A rendered prompt line as commands: each code span, and the line around them with each span as a word, so
 * a command in a span ends where the span does and a span inside a command still stands as its argument. A
 * stdin dash or an `@file` span stays itself, so the flag before it still reads as taking a file form.
 */
function promptCommands({ line, text }: Span): ReadonlyArray<Span> {
  const spans = codeSpans(text);
  let around = "";
  let from = 0;
  for (const span of spans) {
    around += text.slice(from, span.start) + (/^(?:-|@\S+)$/u.test(span.code) ? span.code : "X");
    from = span.end;
  }
  return [
    ...spans.map((span) => ({ line, text: span.code })),
    { line, text: around + text.slice(from) },
  ];
}

const ruleHits = (spans: ReadonlyArray<Span>) =>
  spans.flatMap((span) =>
    FREE_TEXT_ARGV_RULES.filter((rule) => rule.hits(span.text)).map((rule) => ({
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
 * renders as X, then as each text it holds. Every line counts as a command (promptCommands), since a prompt
 * can build its fences in ways no reading of the source follows.
 */
function renderedLines(source: string): ReadonlyArray<ReadonlyArray<Span>> {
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

const promptSpans = (source: string) =>
  renderedLines(source).map((lines) => shellLines(lines, proseContinued).flatMap(promptCommands));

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
  ])("checks a span with %s in linear time", (_, span) => {
    const cpuBefore = process.cpuUsage();

    const hits = ruleHits([{ line: 1, text: span }]);

    const cpu = process.cpuUsage(cpuBefore);
    expect(hits).toEqual([]);
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(250);
  });

  it("reads a TypeScript line of unclosed backtick runs in linear time", () => {
    const line = Array.from({ length: 1500 }, (_, i) => "`".repeat(i + 1)).join(" x ");
    const cpuBefore = process.cpuUsage();

    const commands = promptCommands({ line: 1, text: line });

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
      "an HTML code element",
      "<pre><code>echo start\nacp-mcp-call delegate_task '{}'\n</code></pre>",
      [[2, "inline-acp-arguments"]],
    ],
    [
      "a command right after an HTML code tag",
      '<pre><code>node tools/rca.mjs decide "$brief"</code></pre>',
      [[1, "trailing-expansion"]],
    ],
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
  ])("reads a backtick command substitution in a fenced command %s", (_, command, hits) => {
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
    const hit = { rule: "inline-free-text-flag", text: span };
    const extra = { rule: "inline-free-text-flag", text: `${span} --comment "x"` };
    const valueOf = { rule: "inline-free-text-flag", text: `cmd --comment=${span}` };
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
