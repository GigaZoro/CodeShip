import {
  parse,
  type Assignment,
  type Command,
  type DoubleQuotedChild,
  type HereDoc,
  type Redirection,
  type SyntaxNode,
  type Word,
  type WordPart,
} from "unbash";

import { gitSubcommand } from "./git.ts";

/**
 * A script, and where the original input spells each of its characters: starts[i]..ends[i] covers
 * text[i] with its escapes. Both are empty when an escape such as `\x41` hides the positions.
 */
export interface ShellText {
  readonly text: string;
  readonly starts: ReadonlyArray<number>;
  readonly ends: ReadonlyArray<number>;
}

export interface ShellWord {
  /** The word without its quotes. Expansions such as `$(date)` keep their spelling. */
  readonly value: string;
  /** The word as a script of its own, for programs that run it. */
  readonly script: () => ShellText;
}

export interface ShellRedirect {
  readonly operator: Redirection["operator"];
  /** Undefined when the shell picks the descriptor, as in `{log}> file`. */
  readonly fd: number | undefined;
  /** A path, a here-string, or the body of a heredoc as the program receives it. */
  readonly target: ShellWord;
  readonly delimiter?: string;
}

export interface ShellCommand {
  /** The program's file name in lower case, past wrappers such as `env` and `timeout 60`. */
  readonly name: string;
  /** Assignments scoped to this command, before its program name. */
  readonly assignments?: ReadonlyArray<string>;
  readonly args: ReadonlyArray<ShellWord>;
  readonly redirects: ReadonlyArray<ShellRedirect>;
  /** Another command takes the output, as in `$(…)`. */
  readonly captured: boolean;
  /** Its words do not show all it runs, as in `$CMD`, `… | bash` or PowerShell's `% { … }`. */
  readonly opaque: boolean;
  /** A known script path tells us what file runs, but only inline input lets us read its commands. */
  readonly scriptSource?: "inline" | "file" | "unknown";
  /** A wrapper, such as setsid --fork, returns before its program finishes. */
  readonly detached?: true;
  /** The command whose script this one is in, such as `bash -c` or `eval`. */
  readonly shell?: ShellCommand | undefined;
}

export interface ShellScript {
  readonly commands: ReadonlyArray<ShellCommand>;
  /** The script may run commands that are not listed: broken syntax, too much nesting, or, from
   * `readShellScript`, an opaque command. */
  readonly incomplete: boolean;
  /** Detached programs, background lists, coprocesses and process substitutions can run concurrently. */
  readonly background: boolean;
}

export interface ShellReading {
  /**
   * PowerShell may run the script too, so what either shell runs is listed. It escapes nothing
   * with a backslash: `cd ..\; git push` is two commands there.
   */
  readonly powerShell?: boolean;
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
  readonly flags?: RegExp;
  readonly valueOptions?: ReadonlySet<string>;
  /** Words between the options and the program, such as the duration of `timeout`. */
  readonly operands?: number;
}

/** The options of each wrapper that leave the program in its own words. Any other makes it opaque. */
const WRAPPERS: Record<string, Wrapper> = {
  env: {
    flags: /^-(?:[i0v]*|-ignore-environment|-null|-debug)$/u,
    valueOptions: new Set(["-u", "--unset", "-C", "--chdir"]),
  },
  sudo: {
    flags:
      /^-(?:[AbEHknPS]+|-askpass|-background|-set-home|-reset-timestamp|-non-interactive|-preserve-groups|-stdin|-preserve-env(?:=.*)?)$/u,
    valueOptions: new Set([
      "-u",
      "--user",
      "-g",
      "--group",
      "-h",
      "--host",
      "-p",
      "--prompt",
      "-C",
      "--close-from",
      "-D",
      "--chdir",
      "-R",
      "--chroot",
      "-T",
      "--command-timeout",
    ]),
  },
  nice: { flags: /^--?\d+$/u, valueOptions: new Set(["-n", "--adjustment"]) },
  nohup: {},
  exec: { flags: /^-[cl]+$/u, valueOptions: new Set(["-a"]) },
  command: { flags: /^-[pvV]+$/u },
  builtin: {},
  time: {
    flags: /^-(?:[apqv]+|-append|-portability|-quiet|-verbose)$/u,
    valueOptions: new Set(["-f", "--format", "-o", "--output"]),
  },
  timeout: {
    flags: /^-(?:[fpv]+|-foreground|-preserve-status|-verbose)$/u,
    valueOptions: new Set(["-k", "--kill-after", "-s", "--signal"]),
    operands: 1,
  },
  stdbuf: { valueOptions: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]) },
  caffeinate: { flags: /^-[dimsu]+$/u, valueOptions: new Set(["-t", "-w"]) },
  setsid: { flags: /^-(?:[cfw]+|-ctty|-fork|-wait)$/u },
  ionice: {
    flags: /^-(?:t|-ignore)$/u,
    valueOptions: new Set(["-c", "--class", "-n", "--classdata"]),
  },
  taskset: { flags: /^-(?:[ac]+|-all-tasks|-cpu-list)$/u, operands: 1 },
  flock: {
    flags: /^-(?:[sxeunoF]+|-shared|-exclusive|-unlock|-nb|-nonblock|-close|-no-fork|-verbose)$/u,
    valueOptions: new Set(["-w", "--wait", "--timeout", "-E", "--conflict-exit-code"]),
    operands: 1,
  },
  xargs: {
    flags:
      /^-(?:[0oprtx]+|[eil].*|-null|-open-tty|-interactive|-no-run-if-empty|-verbose|-exit|-(?:replace|eof|max-lines)(?:=.*)?)$/u,
    valueOptions: new Set([
      "-a",
      "--arg-file",
      "-d",
      "--delimiter",
      "-E",
      "-I",
      "-J",
      "-L",
      "-R",
      "-S",
      "-n",
      "--max-args",
      "-P",
      "--max-procs",
      "-s",
      "--max-chars",
      "--process-slot-var",
    ]),
  },
};

export const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const READS_SCRIPTS: ReadonlySet<string> = new Set([...SHELLS, "source", "."]);
const RUNS_SCRIPTS: ReadonlySet<string> = new Set([...READS_SCRIPTS, "eval", "trap"]);
const STANDARD_INPUT: ReadonlySet<string> = new Set(["-", "/dev/stdin", "/dev/fd/0"]);
/** After these, `find` runs the words up to `;` or `+` as a command. */
const FIND_ACTIONS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** A program named by an expansion, a block, or an option that a wrapper left unread. */
const UNKNOWN_PROGRAM = /^[-$`]|[)}`]$/u;
/** PowerShell's `{ git push }` and `@(git push)`, which bash reads as plain words. */
const POWERSHELL_BLOCK = /^[^"'\\`$]*(?:\{[^{}]*$|@\((?:[^)@\s]|@(?!\())*\s)/u;

export function locatedText(text: string): ShellText {
  const starts = Array.from({ length: text.length }, (_, index) => index);
  return { text, starts, ends: starts.map((start) => start + 1) };
}

const unlocatedText = (text: string): ShellText => ({ text, starts: [], ends: [] });

/**
 * The commands of a script and of every shell script inside it, as in `bash -lc '…'`.
 * A variable program name makes the command list incomplete even when all syntax parsed.
 */
export function readShellScript(
  input: string,
  { powerShell = false }: ShellReading = {},
): ShellScript & { readonly syntaxComplete: boolean } {
  const budget: ReadBudget = { remaining: NODE_LIMIT };
  const commands: ShellCommand[] = [];
  let syntaxComplete = true;
  let opaque = false;
  let background = false;
  const readings = [input];
  // A slash is an ordinary character in both shells.
  if (powerShell && input.includes("\\")) readings.push(input.replaceAll("\\", "/"));
  const pending: Array<{ sources: () => ShellText[]; depth: number; shell?: ShellCommand }> = [
    { sources: () => readings.map((reading) => locatedText(reading)), depth: 0 },
  ];
  // Each script is built when its turn comes, so the budget also bounds the memory they take.
  for (const { sources, depth, shell } of pending) {
    for (const source of sources()) {
      if (depth > MAX_SHELL_DEPTH || budget.remaining < 0) {
        return { commands, incomplete: true, background, syntaxComplete: false };
      }
      const script = readCommands(source, budget);
      syntaxComplete &&= !script.incomplete;
      background ||= script.background;
      for (const command of script.commands) {
        const captured = command.captured || shell?.captured === true;
        const placed: ShellCommand = { ...command, captured, shell };
        commands.push(placed);
        opaque ||= placed.opaque;
        if (RUNS_SCRIPTS.has(placed.name)) {
          pending.push({ sources: () => shellScripts(placed), depth: depth + 1, shell: placed });
        }
      }
    }
  }
  return { commands, incomplete: !syntaxComplete || opaque, background, syntaxComplete };
}

/** The commands of one script. Scripts it passes to another shell stay arguments. */
export function readCommands(
  source: ShellText,
  budget: ReadBudget = { remaining: NODE_LIMIT },
): ShellScript {
  const commands: ShellCommand[] = [];
  let incomplete = false;
  let background = false;
  try {
    const pending: Visit[] = [{ node: parse(source.text), source, captured: false }];
    for (let visit = pending.pop(); visit !== undefined; visit = pending.pop()) {
      const { node } = visit;
      budget.remaining -=
        node.type === "Script" ? 1 + (node.end - node.pos) / CHARACTERS_PER_NODE : 1;
      if (budget.remaining < 0) return { commands, incomplete: true, background };
      if (node.type === "Script" && node.errors?.length) incomplete = true;
      if (
        (node.type === "Statement" && node.background) ||
        node.type === "Coproc" ||
        node.type === "ProcessSubstitution"
      ) {
        background = true;
      }
      if (node.type === "Command") {
        for (const command of shellCommands(node, visit)) {
          background ||= command.detached === true;
          commands.push(command);
        }
      }
      pushChildren(pending, visit);
    }
  } catch (error) {
    // The parser recurses, so deeply nested input overflows its stack.
    if (!(error instanceof RangeError)) throw error;
    incomplete = true;
  }
  return { commands, incomplete, background };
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

/** A command, and the ones `find -exec` runs. */
function shellCommands(command: Command, { source, captured }: Visit): ShellCommand[] {
  if (!command.name) return [];
  const words = [command.name, ...command.args];
  const redirects = command.redirects.flatMap((redirect) => shellRedirect(redirect, source) ?? []);
  const first = shellCommand(words, redirects, source, captured, command.prefix);
  if (first.name !== "find") return [first];
  const found = [first];
  let action: Array<Word | Assignment> | undefined;
  for (const word of words) {
    const value = wordValue(word);
    if (action === undefined) {
      if (FIND_ACTIONS.has(value)) action = [];
    } else if (value !== ";" && value !== "+") {
      action.push(word);
    } else {
      if (action.length > 0) found.push(shellCommand(action, [], source, captured));
      action = undefined;
    }
  }
  return found;
}

function shellCommand(
  words: ReadonlyArray<Word | Assignment>,
  redirects: ReadonlyArray<ShellRedirect>,
  source: ShellText,
  captured: boolean,
  prefix: Command["prefix"] = [],
): ShellCommand {
  const { index, unsure, addsInput, detached, assignments } = findProgram(words, prefix);
  const name = programName(words[index]!);
  const args = words.slice(index + 1).map((word) => shellWord(word, source));
  // `xargs git -C app` takes even the subcommand from its input.
  const namedByInput =
    addsInput &&
    (name === "git" ? gitSubcommand(args.map(({ value }) => value)) : args[0]) === undefined;
  const scriptSource = READS_SCRIPTS.has(name)
    ? shellScriptSource(args, redirects, assignments)
    : undefined;
  return {
    name,
    ...(assignments.length ? { assignments } : {}),
    args,
    redirects,
    captured,
    ...(detached ? { detached: true } : {}),
    ...(scriptSource ? { scriptSource } : {}),
    opaque:
      unsure ||
      namedByInput ||
      UNKNOWN_PROGRAM.test(name) ||
      // `echo { git push }` prints the block in both shells.
      (name !== "echo" && words.some(({ text }) => POWERSHELL_BLOCK.test(text))) ||
      scriptSource === "unknown",
  };
}

function shellScriptSource(
  args: ReadonlyArray<ShellWord>,
  redirects: ReadonlyArray<ShellRedirect>,
  assignments: ReadonlyArray<string>,
): "inline" | "file" | "unknown" {
  const { inline, file, fromStdin, startupFile } = shellInput(args);
  const readsFile =
    startupFile || assignments.some((entry) => /^(?:BASH_ENV|ENV|ZDOTDIR)=/u.test(entry));
  if (inline) return readsFile ? "file" : "inline";
  if (!fromStdin) return file && !isOutput(file) ? "file" : "unknown";
  const inputs = redirects.filter(({ fd }) => fd === 0);
  if (inputs.length === 0 || inputs.some(({ target }) => isOutput(target))) return "unknown";
  return !readsFile && inputs.every(({ operator }) => operator.startsWith("<<"))
    ? "inline"
    : "file";
}

/** A process substitution, as in `bash <(curl …)`. */
const isOutput = ({ value }: ShellWord) => value.startsWith("<(");

/** Past the wrappers. `unsure`: one has an option that may take a value or run a script itself. */
function findProgram(words: ReadonlyArray<Word | Assignment>, prefix: Command["prefix"]) {
  const assignments: string[] = [];
  for (const part of prefix) {
    if (part.type === "Assignment" && part.value.type === "Word") {
      assignments.push(`${part.name}=${part.value.value}`);
    }
  }
  let index = 0;
  let unsure = false;
  let addsInput = false;
  let detached = false;
  while (index < words.length) {
    const name = programName(words[index]!);
    if (!Object.hasOwn(WRAPPERS, name)) return { index, unsure, addsInput, detached, assignments };
    const { flags, valueOptions, operands = 0 } = WRAPPERS[name]!;
    addsInput ||= name === "xargs";
    let forks = false;
    let waits = false;
    for (index += 1; index < words.length; index += 1) {
      const value = wordValue(words[index]!);
      if (valueOptions?.has(value)) index += 1;
      else if (value.startsWith("-")) {
        if (name === "setsid") {
          forks ||= value === "--fork" || /^-[cfw]*f/u.test(value);
          waits ||= value === "--wait" || /^-[cfw]*w/u.test(value);
        } else if (name === "sudo") {
          forks ||= value === "--background" || /^-[AbEHknPS]*b/u.test(value);
        }
        // The value can be attached, as in `-k5` and `--signal=9`.
        const option = value.startsWith("--") ? value.split("=", 1)[0]! : value.slice(0, 2);
        unsure ||= value !== "--" && !flags?.test(value) && !valueOptions?.has(option);
      } else if (/^[A-Za-z_]\w*=/u.test(value)) assignments.push(value);
      else break;
    }
    detached ||= forks && !waits;
    index += operands;
  }
  // A wrapper with nothing to run is the program, as `env` is when it lists the variables.
  return { index: 0, unsure, addsInput, detached, assignments };
}

function programName(word: Word | Assignment): string {
  // Bash reads `C:\Python312\python.exe` unquoted as escapes; Windows meant a path. A backslash at
  // the end of a line only continues it.
  const text = word.text.replaceAll("\\\n", "");
  const path = text.includes("\\") ? text.replace(/^["']|["']$/gu, "") : wordValue(word);
  return (path.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
}

/** The word a program receives. Scripts written on Windows end lines with `\r\n`. */
function wordValue(word: Word | Assignment): string {
  return (word.type === "Word" ? word.value : word.text).replace(/\r$/u, "");
}

function shellWord(word: Word | Assignment, source: ShellText): ShellWord {
  return {
    value: wordValue(word),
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
  const script = () => heredocScript(redirect, source);
  return {
    operator,
    fd,
    target: {
      get value() {
        return script().text;
      },
      script,
    },
    delimiter: redirect.delimiter?.value ?? "",
  };
}

/** The body as the program receives it, with its expansions still spelled out. */
function heredocScript({ operator, delimiter, body }: HereDoc, source: ShellText): ShellText {
  const builder = new ShellTextBuilder(source, operator === "<<-");
  if (delimiter?.quoted) builder.addRaw(body.text, body.pos);
  else if (body.parts === undefined) builder.addEscaped(body, HEREDOC_ESCAPES);
  else {
    for (const part of body.parts) {
      if (part.type === "Literal") builder.addEscaped(part, HEREDOC_ESCAPES);
      else builder.addRaw(part.text, part.pos);
    }
  }
  return builder.build();
}

/** What a program that reads its script from standard input is given in the command itself. */
export function stdinScripts(command: ShellCommand): ShellText[] {
  return command.redirects
    .filter(({ operator, fd }) => operator.startsWith("<<") && fd === 0)
    .map(({ target }) => target.script());
}

/** The scripts a command runs from its own words or input: `bash -lc '…'`, `sh <<EOF`, `eval '…'`. */
export function shellScripts(command: ShellCommand): ShellText[] {
  const { name, args } = command;
  if (READS_SCRIPTS.has(name)) {
    const { inline, fromStdin } = shellInput(args);
    return inline ? [inline.script()] : fromStdin ? stdinScripts(command) : [];
  }
  if (!RUNS_SCRIPTS.has(name)) return [];
  const words = args[0]?.value === "--" ? args.slice(1) : args;
  // `trap 'git push' EXIT` runs its first word later; `trap EXIT` and `trap - EXIT` run nothing.
  if (name === "trap") {
    return words.length > 1 && !words[0]!.value.startsWith("-") ? [words[0]!.script()] : [];
  }
  if (words.length > 1) return [unlocatedText(words.map(({ value }) => value).join(" "))];
  return words.map((word) => word.script());
}

/** Where a shell finds its script. With none of them, `-c` is missing its script. */
function shellInput(args: ReadonlyArray<ShellWord>): {
  readonly inline?: ShellWord | undefined;
  readonly file?: ShellWord | undefined;
  readonly fromStdin: boolean;
  readonly startupFile: boolean;
} {
  let index = 0;
  let inline = false;
  let fromStdin = false;
  let startupFile = false;
  // Every option comes first: `bash -c -e 'git push'` runs the last word.
  for (; index < args.length; index += 1) {
    const { value } = args[index]!;
    if (!/^[-+]./u.test(value)) break;
    if (value === "--") {
      index += 1;
      break;
    }
    if (value.startsWith("--")) {
      if (/^--(?:rcfile|init-file)(?:=|$)/u.test(value)) {
        startupFile = true;
        if (!value.includes("=")) index += 1;
      }
      continue;
    }
    if (/^-.*c/u.test(value)) inline = true;
    if (/^-.*s/u.test(value)) fromStdin = true;
    // Each `o` takes the name of an option from the next words, as in `-euo pipefail`.
    index += value.match(/o/giu)?.length ?? 0;
  }
  const first = args[index];
  if (inline) return { inline: first, fromStdin: false, startupFile };
  if (fromStdin || first === undefined || STANDARD_INPUT.has(first.value))
    return { fromStdin: true, startupFile };
  return { file: first, fromStdin: false, startupFile };
}

/** Keeps the spelling of expansions, which the program receives already expanded. */
function wordScript(word: Word, source: ShellText): ShellText {
  const parts: ReadonlyArray<WordPart> = word.parts ?? [
    { type: "Literal", pos: word.pos, end: word.end, text: word.text, value: word.value },
  ];
  if (!parts.every(isPlaced)) return unlocatedText(word.value);
  const builder = new ShellTextBuilder(source);
  for (const part of parts) builder.addPart(part);
  return builder.build();
}

/** False when an escape such as `\x41` hides where each character stands. */
const isPlaced = (part: WordPart) =>
  part.type !== "AnsiCQuoted" || part.value === part.text.slice(2, -1);

/** What a backslash escapes between double quotes, and in a heredoc whose delimiter is unquoted. */
const DOUBLE_QUOTED_ESCAPES = '$`"\\\n';
const HEREDOC_ESCAPES = "$`\\\n";

class ShellTextBuilder {
  private text = "";
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  private readonly source: ShellText;
  /** `<<-` drops the tabs that start each line. */
  private readonly stripTabs: boolean;
  private atLineStart = true;

  constructor(source: ShellText, stripTabs = false) {
    this.source = source;
    this.stripTabs = stripTabs;
  }

  addPart(part: WordPart): void {
    switch (part.type) {
      case "Literal":
        return this.addEscaped(part);
      case "SingleQuoted":
        return this.addRaw(part.value, part.pos + 1);
      case "AnsiCQuoted":
        return this.addRaw(part.value, part.pos + 2);
      case "DoubleQuoted":
      case "LocaleString":
        for (const child of part.parts) this.addDoubleQuotedChild(child);
        return;
      default:
        return this.addRaw(part.text, part.pos);
    }
  }

  build(): ShellText {
    const { text, starts, ends } = this;
    return this.source.starts.length > 0 ? { text, starts, ends } : unlocatedText(text);
  }

  private addDoubleQuotedChild(child: DoubleQuotedChild): void {
    if (child.type === "Literal") this.addEscaped(child, DOUBLE_QUOTED_ESCAPES);
    else this.addRaw(child.text, child.pos);
  }

  addRaw(text: string, pos: number): void {
    for (let index = 0; index < text.length; index += 1) this.push(text[index]!, pos + index, 1);
  }

  /** Without `escapes`, a backslash escapes any character. */
  addEscaped({ text, pos }: { text: string; pos: number }, escapes?: string): void {
    for (let index = 0; index < text.length; index += 1) {
      const next = text[index + 1];
      if (text[index] !== "\\" || next === undefined || escapes?.includes(next) === false) {
        this.push(text[index]!, pos + index, 1);
        continue;
      }
      // A backslash-newline joins lines and spells nothing.
      if (next !== "\n") this.push(next, pos + index, 2);
      index += 1;
    }
  }

  private push(character: string, pos: number, length: number): void {
    if (this.stripTabs && this.atLineStart && character === "\t") return;
    this.atLineStart = character === "\n";
    this.text += character;
    this.starts.push(this.source.starts[pos]!);
    this.ends.push(this.source.ends[pos + length - 1]!);
  }
}
