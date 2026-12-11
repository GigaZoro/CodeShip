// `land`, `land-rebased` and `push` each push to main under the landing turn, whatever their
// arguments. Node runs the script as a whole step, so `printf`, `echo` or `grep` that only name it
// land nothing.
const LAND_STEP =
  /^(?:[A-Za-z_]\w*=\S*\s+)*\S*node(?:\.exe)?\s+\S*landing-turn\.cjs\s+(land|land-rebased|push)(?:[\s<>].*)?$/i;
/** How far up its delegating chats a change looks for the one it lands through; real chains are one or two deep. */
export const LANDING_UNIT_MAX_DEPTH = 8;
// A shell started on one quoted script, as Codex and `bash -c` run commands.
const SHELL_SCRIPT =
  /^\s*\S*(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-\w*c(?:ommand)?\s+(['"])([\s\S]*)\1\s*$/i;
const SEPARATORS = new Set([";", "&", "|", "(", ")", "\n"]);
const QUOTED_BLANK = "\u0000";
// Joins a double-quoted word that substitutes a command: one word to the landing match, separate
// words to the checks of what the substitution runs.
const SUBSTITUTED_BLANK = "\u0001";

/** Whether the double-quoted text starting at `start` substitutes a command: `$(…)` or a backtick. */
function runsCode(command: string, start: number): boolean {
  for (let index = start; index < command.length; index++) {
    const char = command[index]!;
    if (char === "\\") index++;
    else if (char === '"') return false;
    else if (char === "`" || (char === "$" && command[index + 1] === "(")) return true;
  }
  return false;
}

/**
 * The words a shell runs, without their quoting or comments: quotes and escapes go, and a quoted
 * or escaped separator is only text.
 */
function unquote(command: string): string {
  let words = "";
  let quote: string | null = null;
  let literal = true;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote === null && char === "\\") {
      const continuation = /^\r?\n/.exec(command.slice(index + 1));
      if (continuation !== null) {
        words += " ";
        index += continuation[0].length;
      } else if (index + 1 < command.length) {
        index++;
        const escaped = command[index]!;
        words += SEPARATORS.has(escaped) ? " " : escaped;
      }
      continue;
    }
    // Inside double quotes a backslash escapes only these, so `\"` does not end the quote.
    if (quote === '"' && char === "\\" && /^["\\$`\n]/.test(command[index + 1] ?? "")) {
      index++;
      if (command[index] !== "\n") words += command[index];
      continue;
    }
    // A `#` that starts a word comments out the rest of its line.
    if (quote === null && char === "#" && /(?:^|[\s;&|()])$/.test(words)) {
      const end = command.indexOf("\n", index);
      if (end === -1) break;
      index = end - 1;
      continue;
    }
    if (char === "'" || char === '"') {
      if (quote === null) {
        quote = char;
        literal = char === "'" || !runsCode(command, index + 1);
      } else if (quote === char) quote = null;
      else words += char;
      continue;
    }
    // Quoted text stays one word: `"node landing-turn.cjs land"` is a string PowerShell prints and
    // no shell runs as the script, a substitution in it included.
    words +=
      quote !== null && (SEPARATORS.has(char) || /\s/.test(char))
        ? literal
          ? QUOTED_BLANK
          : SUBSTITUTED_BLANK
        : char;
  }
  return words;
}

/** The script a command runs, through a `bash -c` style wrapper's own quoting. */
function wrappedScript(command: string): string {
  const wrapped = SHELL_SCRIPT.exec(command);
  // Inside the wrapper's double quotes a backslash escapes only these, as in unquote.
  return wrapped === null
    ? command
    : wrapped[1] === '"'
      ? wrapped[2]!.replace(/\\(["\\$`])/g, "$1")
      : wrapped[2]!;
}

/** The words of the script a command runs, through a `bash -c` style wrapper's own quoting. */
function scriptWords(command: string): string {
  return unquote(wrappedScript(command))
    .replace(/\d*>&\d+|&>>?/g, " ")
    .replace(/[\s;]+$/, "");
}

/**
 * Whether a shell command's success proves the landing script's push to main ran and succeeded:
 * the script runs in the command's last `;` list, joined to its other steps only by `&&`, so the
 * list's exit status, which is the command's, fails whenever the landing does.
 */
export const invokesLandCommand = (command: string): boolean =>
  landingSubcommands(command).length > 0;

// A step that ends or replaces the shell (`exit 0`, `exec>/dev/null true`), runs other shell
// code in it (`source`, `.`, `eval`), or runs a command word the shell expands can succeed
// before the landing runs, so a command with one proves nothing.
const ENDS_SHELL =
  /(?:^|[\s;&|()<>{}\u0001])(?:exit|exec|logout|source|eval|\.)(?=$|[\s;&|()<>{}\u0001])/;
const EXPANDED_COMMAND = /(?:^|[;&|(){}\u0001])\s*(?:[A-Za-z_]\w*=\S*\s+)*[`$]/;
const endsShell = (text: string) => ENDS_SHELL.test(text) || EXPANDED_COMMAND.test(text);

/** The landing script's subcommands in a command whose success proves each of them ran. */
const landingSubcommands = (command: string): ReadonlyArray<string> => {
  const words = scriptWords(command);
  // A line ending in an operator continues on the next line that has words, comments gone, so
  // the blank lines between start no new list.
  const lists = words.replace(/(&&|\|\|?)\s+/g, "$1 ").split(/[;\n]/);
  const last = lists.pop() ?? "";
  const steps = last.split("&&");
  if (steps.some((step) => /[|&()]/.test(step))) return [];
  const landings = steps.map((step) => LAND_STEP.exec(step.trim()));
  if (
    lists.some(endsShell) ||
    steps.some((step, index) => landings[index] === null && endsShell(step))
  ) {
    return [];
  }
  return landings.flatMap((landing) => (landing === null ? [] : [landing[1]!.toLowerCase()]));
};

/** How many characters of the line break at `index` a preceding backslash removes, 0 if none. */
const continuationLength = (script: string, index: number) =>
  script.startsWith("\r\n", index) ? 2 : script[index] === "\n" ? 1 : 0;

const CHANGES_DIRECTORY = /^(?:cd|pushd|chdir|set-location|sl)$/i;
const OPERATOR_CHARS = new Set([";", "&", "|", "(", ")", "<", ">", "`", "{", "}", "\n"]);

/**
 * A script's shell words, quoting gone but each quoted word kept whole, minus every redirection
 * and its target: `land &>cd` and `land >"build cd"` write files and move nowhere.
 */
function wordsOutsideRedirections(script: string): ReadonlyArray<string> {
  const words: Array<string> = [];
  let word = "";
  let quoted = false;
  let redirecting = false;
  const endWord = () => {
    if (word !== "" || quoted) {
      if (!redirecting) words.push(word);
      redirecting = false;
    }
    word = "";
    quoted = false;
  };
  for (let index = 0; index < script.length; index++) {
    const char = script[index]!;
    if (char === "\\") {
      const continuation = continuationLength(script, index + 1);
      if (continuation > 0) index += continuation;
      else if (index + 1 < script.length) word += script[++index];
      continue;
    }
    if (char === "'") {
      const end = script.indexOf("'", index + 1);
      const close = end === -1 ? script.length : end;
      word += script.slice(index + 1, close);
      quoted = true;
      index = close;
      continue;
    }
    if (char === '"') {
      // Inside double quotes a backslash escapes `"`, `\`, `$` and a backtick, so `\"` closes nothing,
      // and before a line break joins the lines, so `"c\<newline>d"` is `cd`. A substitution runs its
      // words, and PowerShell's `"$(cd ..)"` moves the shell itself.
      const substitutes = runsCode(script, index + 1);
      const start = word.length;
      for (index++; index < script.length && script[index] !== '"'; index++) {
        if (script[index] === "\\") {
          const continuation = continuationLength(script, index + 1);
          if (continuation > 0) {
            index += continuation;
            continue;
          }
        }
        const escaped = script[index] === "\\" && /["\\$`]/.test(script[index + 1] ?? "");
        word += script[escaped ? ++index : index];
      }
      if (substitutes) {
        words.push(
          ...word
            .slice(start)
            .split(/[\s;&|()<>`{}$]+/)
            .filter((part) => part !== ""),
        );
      }
      quoted = true;
      continue;
    }
    if (char === "#" && word === "" && !quoted) {
      const end = script.indexOf("\n", index);
      if (end === -1) break;
      index = end - 1;
      continue;
    }
    if (/\s/.test(char) || OPERATOR_CHARS.has(char)) {
      if (char === "<" || char === ">") {
        // `2>` and `&>` redirect; the digits before them are no word.
        if (!quoted && /^\d*$/.test(word)) word = "";
        endWord();
        while (/[<>&|]/.test(script[index + 1] ?? "")) index++;
        redirecting = true;
        continue;
      }
      endWord();
      if (OPERATOR_CHARS.has(char)) redirecting = false;
      continue;
    }
    word += char;
  }
  endWord();
  return words;
}

/**
 * Whether a command lands the HEAD of the directory it started in: it changes directory nowhere
 * and runs a landing other than a push of a commit it names.
 */
export const landsInPlace = (command: string): boolean => {
  // `push <commit>` lands the commit it names, whatever the checkout holds.
  if (!landingSubcommands(command).some((subcommand) => subcommand !== "push")) return false;
  return !wordsOutsideRedirections(wrappedScript(command)).some((word) =>
    CHANGES_DIRECTORY.test(word),
  );
};
