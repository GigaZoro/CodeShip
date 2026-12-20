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

// A backtick quotes a command substitution in shell, which is one word however many blanks it holds.
const TOKEN = String.raw`(?:'[^'\n]*'|"(?:[^"\\\n]|\\.)*"|\x60[^\x60\n]*\x60|[^\s;&|<>'"\x60])+`;
const EXPANSION = String.raw`"?(?:\$(?:\{[^}\n]*\}|\([^)\n]*\)|[A-Za-z_]\w*)|\x60[^\x60\n]*\x60)"?`;
// A lone `-` reads stdin; `@path` is the Azure CLI's file form.
const LONE_DASH = String.raw`-(?![\w-])`;
const NOT_FILE_FORM = String.raw`(?!${LONE_DASH}|@)`;
// A redirect after the last argument leaves it last. Each operator reads one way, and a descriptor number
// follows a blank, as the shell reads them.
const REDIRECT = String.raw`(?:[ \t]+(?:\d+|\*)|[ \t]*&?)(?:>>?|<<<|<<-|<<(?![-<])|<(?!<))(?:&\d+|[ \t]*[^\s;&|<>)]+)`;
// An interpreter's options come before its script, or before the code of -c and -e, which is then the
// first word after them; everything after that word is the script's argv.
const OPTIONS = String.raw`(?:[ \t]+-[\w-]+(?:=${TOKEN})?)*`;
const FREE_TEXT_ARGV_RULES = [
  {
    id: "inline-free-text-flag",
    fix: "pass the text with --<flag>-file F, or --<flag> - and the text on stdin",
    pattern: String.raw`--(?:comment|body|criteria|text|input|reason|description|done|error)(?:=|[ \t]+)${NOT_FILE_FORM}\S`,
    flags: "u",
  },
  {
    id: "trailing-expansion",
    fix: "pipe the expansion through stdin instead of passing it last to an interpreter script",
    pattern: String.raw`(?:^|[\s;&|(])(?:node|sh|bash|zsh|python3?)${OPTIONS}[ \t]+(?:-(?=[ \t])|(?!-)${TOKEN})(?:[ \t]+${TOKEN}(?![<>])|${REDIRECT})*?[ \t]+(?=["$\x60])(?<!--[\w-]+-file[ \t]+)${EXPANSION}(?:${REDIRECT})*(?:[ \t]*(?:$|[;&|)}\n])|[ \t]+#)`,
    flags: "u",
  },
  {
    id: "inline-acp-arguments",
    fix: "end the acp-mcp-call with - and feed the tool's JSON arguments on stdin",
    // PowerShell variable names ignore case; a redirect, comment or closing bracket after the `-` is not an
    // argument. acp-mcp-call reads only stdin, so `@file` is inline too.
    pattern: String.raw`(?:\bacp-mcp-call(?:\.cmd)?|\$\{?(?:env:)?T3_ACP_MCP_CALL\}?)['"]?[ \t]+(?:['"]?(?:[\w.-]+|\$\{?(?:env:)?\w+\}?)['"]?|<[^>\s]+>)[ \t]+(?:-[ \t]+)?(?!${LONE_DASH})(?!(?:\d+|\*)[<>])[^\s<>|;&)}\]#]`,
    flags: "iu",
  },
].map((rule) => ({ ...rule, re: new RegExp(rule.pattern, rule.flags) }));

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
      !rule?.re.test(hit.text.replace(entry.span, "X")),
  );
}

interface Span {
  readonly line: number;
  readonly text: string;
}

// A run of backticks opens a code span only where the run starts, and only a run of the same length closes it.
const CODE_SPAN = /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g;
const codeSpans = ({ line, text }: Span): ReadonlyArray<Span> =>
  Array.from(text.matchAll(CODE_SPAN), (m) => ({ line, text: m[2] ?? "" }));

// A shell line that ends in `\` (POSIX) or in a blank and a backtick (PowerShell) goes on on the next line.
const CONTINUED = /(?:(?<!\\)\\|[ \t]`)$/u;
function shellLines(lines: ReadonlyArray<Span>): ReadonlyArray<Span> {
  const joined: Array<Span> = [];
  let open: Span | undefined;
  for (const span of lines) {
    const current = open
      ? { line: open.line, text: `${open.text.replace(CONTINUED, " ")}${span.text}` }
      : span;
    open = CONTINUED.test(current.text) ? current : undefined;
    if (!open) joined.push(current);
  }
  if (open) joined.push(open);
  return joined;
}

const markdown = unified().use(remarkParse);
type MarkdownNode =
  | ReturnType<typeof markdown.parse>
  | ReturnType<typeof markdown.parse>["children"][number];

/**
 * Inline code and every line of a code block, as CommonMark reads them. A heredoc body counts too: telling
 * stdin from argv takes more of the shell's grammar than a lint can read without misreading, and a false hit
 * is only reworded.
 */
function commandSpans(text: string): ReadonlyArray<Span> {
  const spans: Array<Span> = [];
  const visit = (node: MarkdownNode) => {
    const line = node.position?.start.line ?? 1;
    if (node.type === "inlineCode") spans.push({ line, text: node.value.replace(/\r?\n/gu, " ") });
    else if (node.type === "code") {
      const lines = node.value.split(/\r?\n/u);
      // A fenced block's code starts on the line after its opening fence; an indented block's on its own.
      const first = (node.position?.end.line ?? line) - line + 1 > lines.length ? line + 1 : line;
      spans.push(...shellLines(lines.map((code, i) => ({ line: first + i, text: code }))));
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
const promptCommands = (span: Span): ReadonlyArray<Span> => [
  ...codeSpans(span),
  {
    line: span.line,
    text: span.text.replace(CODE_SPAN, (_, __, code: string) =>
      /^(?:-|@\S+)$/u.test(code) ? code : "X",
    ),
  },
];

const ruleHits = (spans: ReadonlyArray<Span>) =>
  spans.flatMap((span) =>
    FREE_TEXT_ARGV_RULES.filter((rule) => rule.re.test(span.text)).map((rule) => ({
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
  renderedLines(source).map((lines) => shellLines(lines).flatMap(promptCommands));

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
    const line = Array.from({ length: 400 }, (_, i) => "`".repeat(i + 1)).join(" x ");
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
  ])("reads the prose around a TypeScript code span that holds %s apart from it", (_, source) => {
    expect(renderedHits(source)).toEqual([]);
  });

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
