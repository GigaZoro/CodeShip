import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import {
  locatedText,
  readCommands,
  shellScripts,
  stdinScripts,
  type ShellCommand,
  type ShellRedirect,
  type ShellText,
  type ShellWord,
} from "@t3tools/shared/shellScript";

export interface EmbeddedScript extends ShellText {
  readonly language: string;
}

export interface SyntaxToken {
  readonly content: string;
  readonly offset: number;
  readonly color?: string;
  readonly fontStyle?: number;
}

type TokenLines = ReadonlyArray<ReadonlyArray<SyntaxToken>>;

interface Interpreter {
  readonly language: string;
  readonly inline: (flag: string) => boolean;
  readonly shortFlags?: RegExp;
  readonly valueOptions?: ReadonlySet<string>;
  readonly scriptFileOptions?: ReadonlySet<string>;
  readonly stdin: "always" | "without-script-file" | "never";
  readonly positionalScript?: number;
  readonly repeatable?: boolean;
  readonly subcommand?: string;
  /** PowerShell matches parameters case-insensitively; the lists above are lowercase. */
  readonly ignoreCase?: boolean;
}

const MAX_DEPTH = 4;

const flagIn =
  (...flags: string[]) =>
  (flag: string) =>
    flags.includes(flag);

const PYTHON: Interpreter = {
  language: "python",
  // Bundles like -uc and -IBc; -W and -X take a value, so a c after them is that value.
  inline: flagIn("-c"),
  shortFlags: /^-(?!-)[bBdEiIOPqRsStuvx]*/u,
  valueOptions: new Set(["-W", "-X"]),
  scriptFileOptions: new Set(["-m"]),
  stdin: "without-script-file",
};

const SQL_SHELL = {
  language: "sql",
  valueOptions: new Set([
    "-d",
    "-h",
    "-u",
    "-U",
    "--dbname",
    "--host",
    "--user",
    "--username",
    "-separator",
    "-nullvalue",
    "-init",
  ]),
  stdin: "always",
  repeatable: true,
} satisfies Omit<Interpreter, "inline">;

const INTERPRETERS: Record<string, Interpreter> = {
  fish: { language: "fish", inline: flagIn("-c", "--command"), stdin: "without-script-file" },
  node: {
    language: "javascript",
    inline: flagIn("-e", "--eval", "-p", "--print", "-pe"),
    valueOptions: new Set([
      "-r",
      "--require",
      "--import",
      "--loader",
      "-C",
      "--conditions",
      "--input-type",
      "--env-file",
      "--env-file-if-exists",
      "--experimental-loader",
    ]),
    stdin: "without-script-file",
  },
  bun: { language: "typescript", inline: flagIn("-e", "--eval", "-p", "--print"), stdin: "never" },
  deno: {
    language: "typescript",
    inline: () => false,
    // `--env-file` takes its optional path only as `--env-file=path`.
    valueOptions: new Set(["-c", "--config", "--import-map", "--ext"]),
    stdin: "never",
    subcommand: "eval",
  },
  ruby: {
    language: "ruby",
    // Bundles like -ne and -lane; -i, -I, -r and -C take a value, so an e after them is that value.
    inline: flagIn("-e"),
    shortFlags: /^-(?!-)(?:[acdlnpsSUvwy]|0[0-7]{0,3}|W[0-7]?|K[\x20-\x7e]?)*/u,
    valueOptions: new Set(["-r", "-I", "-C"]),
    stdin: "without-script-file",
    repeatable: true,
  },
  perl: {
    language: "perl",
    // Bundles like -pe and -0777ne; in -pie or -Me the e is the value of -i or -M.
    inline: flagIn("-e", "-E"),
    shortFlags: /^-(?!-)(?:[acdfgnpsStTuUwWX]|0[0-7]{0,3}|l0?[0-7]{0,3})*/u,
    // -M and -m take their module only attached (`-Mstrict`).
    valueOptions: new Set(["-I"]),
    stdin: "without-script-file",
    repeatable: true,
  },
  osascript: {
    language: "applescript",
    inline: flagIn("-e"),
    valueOptions: new Set(["-l", "-s"]),
    stdin: "without-script-file",
  },
  pwsh: {
    language: "powershell",
    inline: flagIn("-c", "-command"),
    valueOptions: new Set(["-executionpolicy", "-workingdirectory", "-windowstyle"]),
    scriptFileOptions: new Set(["-f", "-file", "-encodedcommand"]),
    stdin: "never",
    ignoreCase: true,
  },
  psql: {
    ...SQL_SHELL,
    inline: flagIn("-c", "--command"),
    // Bundles like -Atc and -Xtf; a c or f after -d, -h, -U and the like is that option's value.
    shortFlags: /^-(?!-)[aAbeEHlnqsStwWxXz01]*/u,
    scriptFileOptions: new Set(["-f", "--file"]),
  },
  mysql: {
    ...SQL_SHELL,
    inline: flagIn("-e", "--execute"),
    // Bundles like -Ne and -sNe; an e after -D, -h, -u and the like is that option's value.
    shortFlags: /^-(?!-)[AbBcCEfGHinNoqrstUvVwWX]*/u,
  },
  sqlite3: { ...SQL_SHELL, inline: flagIn("-cmd"), positionalScript: 1 },
  duckdb: {
    ...SQL_SHELL,
    inline: flagIn("-c", "-cmd"),
    scriptFileOptions: new Set(["-f"]),
    positionalScript: 1,
  },
};
INTERPRETERS.powershell = INTERPRETERS.pwsh!;
INTERPRETERS.mariadb = INTERPRETERS.mysql!;

const DELIMITER_LANGUAGES: Record<string, string> = {
  py: "python",
  python: "python",
  js: "javascript",
  javascript: "javascript",
  ts: "typescript",
  typescript: "typescript",
  sql: "sql",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shellscript",
  bash: "shellscript",
  shell: "shellscript",
  rb: "ruby",
  ruby: "ruby",
  html: "html",
  css: "css",
  md: "markdown",
  markdown: "markdown",
  xml: "xml",
  diff: "diff",
  patch: "diff",
};

/** Returns nothing for commands that do not parse cleanly. */
export function embeddedScripts(command: string): EmbeddedScript[] {
  return scriptsIn(locatedText(command), 0);
}

function scriptsIn(source: ShellText, depth: number): EmbeddedScript[] {
  const { commands, incomplete } = readCommands(source);
  if (incomplete) return [];
  const found: EmbeddedScript[] = [];
  for (const command of commands) {
    for (const script of commandScripts(command)) {
      // A script with escapes such as \x41 has no positions to color.
      if (script.starts.length === 0 || script.text.trim() === "") continue;
      found.push(script);
      if (script.language === "shellscript" && depth + 1 < MAX_DEPTH) {
        found.push(...scriptsIn(script, depth + 1));
      }
    }
  }
  return found;
}

function interpreterFor(name: string): Interpreter | undefined {
  if (/^python(?:\d+(?:\.\d+)?)?$|^pypy3?$|^py$/u.test(name)) return PYTHON;
  return Object.hasOwn(INTERPRETERS, name) ? INTERPRETERS[name] : undefined;
}

function commandScripts(command: ShellCommand): EmbeddedScript[] {
  const interpreter = interpreterFor(command.name);
  const scripts = [
    ...shellScripts(command).map((script) => ({ ...script, language: "shellscript" })),
    ...(interpreter
      ? interpreterScripts(interpreter, command).map((script) => ({
          ...script,
          language: interpreter.language,
        }))
      : []),
  ];
  const writtenLanguage = writtenFileLanguage(command);
  for (const redirect of command.redirects) {
    if (redirect.delimiter === undefined) continue;
    const script = redirect.target.script();
    // The program already runs this heredoc.
    if (scripts.some(({ starts }) => starts[0] === script.starts[0])) continue;
    const language =
      (redirect.fd === 0 ? writtenLanguage : undefined) ?? delimiterLanguage(redirect.delimiter);
    if (language) scripts.push({ ...script, language });
  }
  return scripts;
}

function interpreterScripts(interpreter: Interpreter, command: ShellCommand): ShellText[] {
  const { scripts, scriptFromFile } = interpreterArgs(interpreter, command.args);
  if (scripts.length > 0) {
    return scripts.map(({ word, start }) => sliceText(word.script(), start));
  }
  return interpreter.stdin === "never" || scriptFromFile ? [] : stdinScripts(command);
}

interface ScriptArgument {
  readonly word: ShellWord;
  readonly start: number;
}

function interpreterArgs(
  interpreter: Interpreter,
  args: ReadonlyArray<ShellWord>,
): { scripts: ScriptArgument[]; scriptFromFile: boolean } {
  const positionals: ShellWord[] = [];
  const scripts: ScriptArgument[] = [];
  const whole = (word: ShellWord): ScriptArgument => ({ word, start: 0 });
  let optionsEnded = false;
  let scriptFromFile = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const flag = interpreter.ignoreCase ? arg.value.toLowerCase() : arg.value;
    if (!optionsEnded && flag === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && flag.startsWith("-") && flag !== "-") {
      let [name = flag, value] = flag.startsWith("--") ? flag.split(/=(.*)/su) : [flag];
      const at = interpreter.shortFlags?.exec(flag)?.[0].length;
      if (at && at < flag.length) [name, value] = [`-${flag[at]}`, flag.slice(at + 1) || undefined];
      if (interpreter.scriptFileOptions?.has(name)) {
        if (!interpreter.repeatable) return { scripts, scriptFromFile: true };
        // SQL shells run `-f` files and `-c` statements alike, in order.
        scriptFromFile = true;
        if (value === undefined) index += 1;
        continue;
      }
      if (interpreter.inline(name)) {
        const next = args[index + 1];
        if (value !== undefined) scripts.push({ word: arg, start: flag.length - value.length });
        else if (next) scripts.push(whole(next));
        else return { scripts, scriptFromFile: true };
        if (!interpreter.repeatable) return { scripts, scriptFromFile };
        if (value === undefined) index += 1;
        continue;
      }
      if (value === undefined && interpreter.valueOptions?.has(name)) index += 1;
      continue;
    }
    positionals.push(arg);
    if (interpreter.stdin === "without-script-file" && !interpreter.subcommand) break;
  }

  if (interpreter.subcommand) {
    if (positionals[0]?.value !== interpreter.subcommand) return { scripts, scriptFromFile: true };
    return { scripts: positionals.slice(1, 2).map(whole), scriptFromFile: false };
  }
  if (interpreter.positionalScript !== undefined) {
    scripts.push(...positionals.slice(interpreter.positionalScript).map(whole));
  }
  // SQL shells take databases as positional arguments, not script files.
  if (interpreter.stdin === "always") return { scripts, scriptFromFile };
  const first = positionals[0];
  return { scripts, scriptFromFile: first !== undefined && first.value !== "-" };
}

function sliceText(script: ShellText, start: number): ShellText {
  return {
    text: script.text.slice(start),
    starts: script.starts.slice(start),
    ends: script.ends.slice(start),
  };
}

const WRITES_FILE: ReadonlySet<ShellRedirect["operator"]> = new Set([">", ">>", ">|", "&>", "&>>"]);

function writtenFileLanguage({ name, args, redirects }: ShellCommand): string | undefined {
  let path: string | undefined;
  if (name === "cat") {
    path = redirects.findLast(({ operator, fd }) => WRITES_FILE.has(operator) && fd === 1)?.target
      .value;
  } else if (name === "tee") {
    path = args.find((arg) => !arg.value.startsWith("-"))?.value;
  }
  if (!path) return undefined;
  const language = getFiletypeFromFileName(path);
  return language === "text" ? undefined : language;
}

function delimiterLanguage(delimiter: string): string | undefined {
  const name = delimiter.toLowerCase();
  return Object.hasOwn(DELIMITER_LANGUAGES, name) ? DELIMITER_LANGUAGES[name] : undefined;
}

export function withEmbeddedScripts(
  code: string,
  lines: TokenLines,
  embedded: ReadonlyArray<EmbeddedScript>,
  tokenize: (text: string, language: string) => TokenLines,
): TokenLines {
  if (embedded.length === 0) return lines;
  const styles = Array.from<SyntaxToken | undefined>({ length: code.length });
  for (const token of lines.flat()) {
    styles.fill(token, token.offset, token.offset + token.content.length);
  }
  for (const script of embedded) {
    let scriptLines: TokenLines;
    try {
      scriptLines = tokenize(script.text, script.language);
    } catch {
      continue;
    }
    for (const token of scriptLines.flat()) {
      if (token.content === "") continue;
      const last = token.offset + token.content.length - 1;
      styles.fill(token, script.starts[token.offset], script.ends[last]);
    }
  }
  return restyledLines(code, styles);
}

function restyledLines(
  code: string,
  styles: ReadonlyArray<SyntaxToken | undefined>,
): SyntaxToken[][] {
  const lines: SyntaxToken[][] = [];
  let start = 0;
  for (const lineBreak of [...code.matchAll(/\r?\n/gu), undefined]) {
    const end = lineBreak?.index ?? code.length;
    const tokens: SyntaxToken[] = [];
    for (let index = start; index < end;) {
      const style = styles[index];
      let next = index + 1;
      while (
        next < end &&
        styles[next]?.color === style?.color &&
        styles[next]?.fontStyle === style?.fontStyle
      ) {
        next += 1;
      }
      tokens.push({
        content: code.slice(index, next),
        offset: index,
        ...(style?.color ? { color: style.color } : {}),
        ...(style?.fontStyle ? { fontStyle: style.fontStyle } : {}),
      });
      index = next;
    }
    lines.push(tokens);
    if (lineBreak) start = lineBreak.index + lineBreak[0].length;
  }
  return lines;
}
