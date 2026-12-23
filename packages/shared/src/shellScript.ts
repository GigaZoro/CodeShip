import {
  parse,
  type Assignment,
  type Command,
  type DoubleQuotedChild,
  type Redirection,
  type SyntaxNode,
  type Word,
  type WordPart,
} from "unbash";

/**
 * A script, and where the original input spells each of its characters: starts[i]..ends[i] covers
 * text[i] with its escapes. Both are empty when an escape such as `\x41` hides the positions.
 */
export interface ShellText {
  readonly text: string;
  readonly starts: ReadonlyArray<number>;
  readonly ends: ReadonlyArray<number>;
}

/** A range of the original input. */
export interface ShellSpan {
  readonly start: number;
  readonly end: number;
}

export interface ShellWord {
  /** The word without its quotes. Expansions such as `$(date)` keep their spelling. */
  readonly value: string;
  readonly span: ShellSpan | undefined;
  /** The word as a script of its own, for programs that run it. */
  readonly script: () => ShellText;
}

export interface ShellRedirect {
  readonly operator: Redirection["operator"];
  /** Undefined when the shell picks the descriptor, as in `{log}> file`. */
  readonly fd: number | undefined;
  /** A path, a here-string, or the body of a heredoc. */
  readonly target: ShellWord;
  readonly delimiter?: string;
}

export interface ShellCommand {
  /** The program's file name in lower case, past wrappers such as `env` and `timeout 60`. */
  readonly name: string;
  readonly args: ReadonlyArray<ShellWord>;
  readonly redirects: ReadonlyArray<ShellRedirect>;
  /** Excludes heredoc bodies, which start on the next line. */
  readonly span: ShellSpan | undefined;
  /** Another command takes the output, as in `$(…)`. */
  readonly captured: boolean;
  /** The shell command whose script this one is in. */
  readonly shell?: ShellCommand | undefined;
}

/** A place that prints none of what it captures: a test, or an assignment to `variables`. */
export interface ShellSink {
  readonly span: ShellSpan;
  readonly variables: ReadonlyArray<string>;
}

export interface ShellScript {
  readonly commands: ReadonlyArray<ShellCommand>;
  readonly sinks: ReadonlyArray<ShellSink>;
  /** Broken syntax or too much nesting: the script may run commands that are not listed. */
  readonly incomplete: boolean;
}

/** Work left for one input, in syntax nodes, shared by every script inside it. */
interface ReadBudget {
  remaining: number;
}

// Commands recorded over months of real use needed fewer than 400 nodes; this bounds a hostile one.
const NODE_LIMIT = 100_000;
// Each nested script is parsed again, so its length counts too.
const CHARACTERS_PER_NODE = 256;
const MAX_SHELL_DEPTH = 4;

interface Wrapper {
  readonly valueOptions: ReadonlySet<string>;
  /** Words between the options and the program, such as the duration of `timeout`. */
  readonly operands?: number;
}

const WRAPPERS: Record<string, Wrapper> = {
  env: { valueOptions: new Set(["-u", "--unset", "-C", "--chdir"]) },
  sudo: { valueOptions: new Set(["-u", "--user", "-g", "--group", "-C", "-D", "--chdir"]) },
  nice: { valueOptions: new Set(["-n", "--adjustment"]) },
  nohup: { valueOptions: new Set() },
  exec: { valueOptions: new Set(["-a"]) },
  command: { valueOptions: new Set() },
  builtin: { valueOptions: new Set() },
  time: { valueOptions: new Set(["-f", "--format", "-o", "--output"]) },
  timeout: { valueOptions: new Set(["-k", "--kill-after", "-s", "--signal"]), operands: 1 },
  stdbuf: { valueOptions: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]) },
  caffeinate: { valueOptions: new Set(["-t", "-w"]) },
  // PowerShell's `try { git push } catch { … }` reads as one command with these words.
  try: { valueOptions: new Set(), operands: 1 },
};

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

/** Bash fills BASH_REMATCH with what `=~` matched, and zsh fills the other two. */
const MATCH_VARIABLES = ["BASH_REMATCH", "MATCH", "match"];

export function locatedText(text: string): ShellText {
  const starts = Array.from({ length: text.length }, (_, index) => index);
  return { text, starts, ends: starts.map((start) => start + 1) };
}

const unlocatedText = (text: string): ShellText => ({ text, starts: [], ends: [] });

/** The commands of a script and of every shell script inside it, as in `bash -lc '…'`. */
export function readShellScript(input: string): ShellScript {
  const budget: ReadBudget = { remaining: NODE_LIMIT };
  const commands: ShellCommand[] = [];
  const sinks: ShellSink[] = [];
  const seen = new Set<string>();
  let incomplete = false;
  const pending: Array<{ sources: () => ShellText[]; depth: number; shell?: ShellCommand }> = [
    { sources: () => [locatedText(input)], depth: 0 },
  ];
  // Each script is built when its turn comes, so the budget also bounds the memory they take.
  for (const { sources, depth, shell } of pending) {
    for (const source of sources()) {
      if (depth > MAX_SHELL_DEPTH || budget.remaining < 0) {
        return { commands, sinks, incomplete: true };
      }
      const script = readCommands(source, budget);
      incomplete ||= script.incomplete;
      for (const sink of script.sinks) sinks.push(sink);
      for (const command of script.commands) {
        // The outer shell runs `$(…)` inside `bash -c "…"`, and the inner script spells it again.
        const place = command.span && `${command.span.start}:${command.span.end}`;
        if (place !== undefined && seen.has(place)) continue;
        if (place !== undefined) seen.add(place);
        const captured = command.captured || shell?.captured === true;
        const placed: ShellCommand = { ...command, captured, shell };
        commands.push(placed);
        if (SHELLS.has(placed.name)) {
          pending.push({ sources: () => shellScripts(placed), depth: depth + 1, shell: placed });
        }
      }
    }
  }
  return { commands, sinks, incomplete };
}

/** The commands of one script. Scripts it passes to another shell stay arguments. */
export function readCommands(
  source: ShellText,
  budget: ReadBudget = { remaining: NODE_LIMIT },
): ShellScript {
  const commands: ShellCommand[] = [];
  const sinks: ShellSink[] = [];
  let incomplete = false;
  try {
    const pending: Visit[] = [{ node: parse(source.text), source, captured: false }];
    for (let visit = pending.pop(); visit !== undefined; visit = pending.pop()) {
      const { node } = visit;
      budget.remaining -=
        node.type === "Script" ? 1 + (node.end - node.pos) / CHARACTERS_PER_NODE : 1;
      if (budget.remaining < 0) return { commands, sinks, incomplete: true };
      if (node.type === "Script" && node.errors?.length) incomplete = true;
      if (node.type === "Command") {
        const command = shellCommand(node, visit);
        if (command) commands.push(command);
      }
      const sink = sinkOf(node, visit.source);
      if (sink) sinks.push(sink);
      pushChildren(pending, visit);
    }
  } catch (error) {
    // The parser recurses, so deeply nested input overflows its stack.
    if (!(error instanceof RangeError)) throw error;
    incomplete = true;
  }
  return { commands, sinks, incomplete };
}

interface Visit {
  readonly node: SyntaxNode;
  readonly source: ShellText;
  readonly captured: boolean;
}

/**
 * Follows every field of a node, not a list of known ones, so no place that runs a command is
 * missed. `toJSON` includes the parser's lazy fields and leaves out the ones that repeat others.
 */
function pushChildren(pending: Visit[], { node, source, captured }: Visit): void {
  const childSource =
    node.type === "Script" && node.source !== undefined ? unlocatedText(node.source) : source;
  const childCaptured = captured || CAPTURING_NODES.has(node.type);
  const fields: object = "toJSON" in node ? (node.toJSON as () => object)() : node;
  const children = Object.values(fields).flat();
  // Last in, first out: pushed backwards, children are visited in source order.
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child: unknown = children[index];
    if (isNode(child)) {
      pending.push({ node: child, source: childSource, captured: childCaptured });
    }
  }
}

const CAPTURING_NODES: ReadonlySet<SyntaxNode["type"]> = new Set([
  "CommandExpansion",
  "ArithmeticCommandExpansion",
  "ProcessSubstitution",
]);

function isNode(value: unknown): value is SyntaxNode {
  return typeof value === "object" && value !== null && "type" in value;
}

function sinkOf(node: SyntaxNode, source: ShellText): ShellSink | undefined {
  const sink = (pos: number, end: number, variables: ReadonlyArray<string>) => {
    const span = spanOf(source, pos, end);
    return span && { span, variables };
  };
  switch (node.type) {
    case "Assignment":
      return sink(node.pos, node.end, [node.name]);
    case "For":
    case "Select":
      return sink(node.name.pos, node.wordlist?.at(-1)?.end ?? node.name.end, [node.name.value]);
    case "TestBinary":
      return node.operator === "=~" ? sink(node.pos, node.end, MATCH_VARIABLES) : undefined;
    case "TestCommand":
    case "ArithmeticCommand":
      return sink(node.pos, node.end, []);
    case "Case":
      return sink(node.word.pos, node.word.end, []);
    default:
      return undefined;
  }
}

function spanOf(source: ShellText, pos: number, end: number): ShellSpan | undefined {
  const start = source.starts[pos];
  const stop = source.ends[end - 1];
  return start === undefined || stop === undefined ? undefined : { start, end: stop };
}

function shellCommand(command: Command, { source, captured }: Visit): ShellCommand | undefined {
  if (!command.name) return undefined;
  const words = [command.name, ...command.args];
  const index = programIndex(words);
  return {
    name: programName(words[index]!),
    args: words.slice(index + 1).map((word) => shellWord(word, source)),
    redirects: command.redirects.flatMap((redirect) => shellRedirect(redirect, source) ?? []),
    span: spanOf(source, command.pos, command.end),
    captured,
  };
}

function programIndex(words: ReadonlyArray<Word | Assignment>): number {
  let index = 0;
  while (index < words.length) {
    const name = programName(words[index]!);
    if (!Object.hasOwn(WRAPPERS, name)) return index;
    const { valueOptions, operands = 0 } = WRAPPERS[name]!;
    index += 1;
    while (index < words.length) {
      const value = wordValue(words[index]!);
      const isOption = value.startsWith("-");
      if (isOption || /^[A-Za-z_]\w*=/u.test(value)) {
        index += isOption && valueOptions.has(value) ? 2 : 1;
      } else {
        break;
      }
    }
    index += operands;
  }
  // A wrapper with nothing to run is the program, as `env` is when it lists the variables.
  return 0;
}

function programName(word: Word | Assignment): string {
  // Bash reads `C:\Python312\python.exe` unquoted as escapes; Windows meant a path.
  const path = word.text.includes("\\") ? word.text.replace(/^["']|["']$/gu, "") : wordValue(word);
  return (path.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
}

/** The word a program receives. Scripts written on Windows end lines with `\r\n`. */
function wordValue(word: Word | Assignment): string {
  return (word.type === "Word" ? word.value : word.text).replace(/\r$/u, "");
}

function shellWord(word: Word | Assignment, source: ShellText): ShellWord {
  return {
    value: wordValue(word),
    span: spanOf(source, word.pos, word.end),
    script: () => (word.type === "Word" ? wordScript(word, source) : unlocatedText(word.text)),
  };
}

function shellRedirect(redirect: Redirection, source: ShellText): ShellRedirect | undefined {
  const { operator, descriptor } = redirect;
  const fd =
    descriptor === undefined
      ? operator.startsWith("<")
        ? 0
        : 1
      : descriptor.type === "FileDescriptor"
        ? descriptor.value
        : undefined;
  if (redirect.type !== "HereDoc") {
    return redirect.target && { operator, fd, target: shellWord(redirect.target, source) };
  }
  const { pos, end, text } = redirect.body;
  const script = () => ({
    text,
    starts: source.starts.slice(pos, end),
    ends: source.ends.slice(pos, end),
  });
  return {
    operator,
    fd,
    target: { value: text, span: spanOf(source, pos, end), script },
    delimiter: redirect.delimiter?.value ?? "",
  };
}

/** What a program that reads its script from standard input is given in the command itself. */
export function stdinScripts(command: ShellCommand): ShellText[] {
  return command.redirects
    .filter(({ operator, fd }) => operator.startsWith("<<") && fd === 0)
    .map(({ target }) => target.script());
}

/** The scripts a shell runs from its command line, as in `bash -lc '…'` or `sh <<EOF`. */
export function shellScripts(command: ShellCommand): ShellText[] {
  if (!SHELLS.has(command.name)) return [];
  const { args } = command;
  let index = 0;
  let inline = false;
  let fromStdin = false;
  // Every option comes first: `bash -c -e 'git push'` runs the last word.
  for (; index < args.length; index += 1) {
    const { value } = args[index]!;
    if (!/^[-+]./u.test(value)) break;
    if (value === "--") {
      index += 1;
      break;
    }
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/u.test(value)) inline = true;
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/u.test(value)) fromStdin = true;
    if (/^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/u.test(value)) index += 1;
  }
  const first = args[index];
  if (inline) return first ? [first.script()] : [];
  // Any other operand is a script file, except `-`, which is standard input.
  fromStdin ||= first === undefined || first.value === "-";
  return fromStdin ? stdinScripts(command) : [];
}

/** Keeps the spelling of expansions, which the program receives already expanded. */
function wordScript(word: Word, source: ShellText): ShellText {
  const builder = new ShellTextBuilder(source);
  const parts: ReadonlyArray<WordPart> = word.parts ?? [
    { type: "Literal", pos: word.pos, end: word.end, text: word.text, value: word.value },
  ];
  const located = source.starts.length > 0 && parts.every((part) => builder.addPart(part));
  return located ? builder.build() : unlocatedText(word.value);
}

class ShellTextBuilder {
  private text = "";
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  private readonly source: ShellText;

  constructor(source: ShellText) {
    this.source = source;
  }

  /** False when the part's characters have no positions of their own. */
  addPart(part: WordPart): boolean {
    switch (part.type) {
      case "Literal":
        return this.addEscaped(part, false);
      case "SingleQuoted":
        return this.addRaw(part.value, part.pos + 1);
      case "DoubleQuoted":
      case "LocaleString":
        return part.parts.every((child) => this.addDoubleQuotedChild(child));
      case "AnsiCQuoted":
        return part.value === part.text.slice(2, -1) && this.addRaw(part.value, part.pos + 2);
      default:
        return this.addRaw(part.text, part.pos);
    }
  }

  build(): ShellText {
    return { text: this.text, starts: this.starts, ends: this.ends };
  }

  private addDoubleQuotedChild(child: DoubleQuotedChild): boolean {
    return child.type === "Literal"
      ? this.addEscaped(child, true)
      : this.addRaw(child.text, child.pos);
  }

  private addRaw(text: string, pos: number): boolean {
    for (let index = 0; index < text.length; index += 1) this.push(text[index]!, pos + index, 1);
    return true;
  }

  private addEscaped(
    literal: { pos: number; text: string; value: string },
    doubleQuoted: boolean,
  ): boolean {
    const before = this.text.length;
    const { text, pos } = literal;
    for (let index = 0; index < text.length; index += 1) {
      const next = text[index + 1];
      if (
        text[index] === "\\" &&
        next !== undefined &&
        (!doubleQuoted || '$`"\\\n'.includes(next))
      ) {
        // A backslash-newline joins lines and spells nothing.
        if (next !== "\n") this.push(next, pos + index, 2);
        index += 1;
      } else {
        this.push(text[index]!, pos + index, 1);
      }
    }
    return this.text.slice(before) === literal.value;
  }

  private push(character: string, pos: number, length: number): void {
    this.text += character;
    this.starts.push(this.source.starts[pos]!);
    this.ends.push(this.source.ends[pos + length - 1]!);
  }
}
