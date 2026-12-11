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

/**
 * The words a shell runs, without their quoting or comments: quotes and escapes go, and a quoted
 * or escaped separator is only text.
 */
function unquote(command: string): string {
  let words = "";
  let quote: string | null = null;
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
      if (quote === null) quote = char;
      else if (quote === char) quote = null;
      else words += char;
      continue;
    }
    words += quote !== null && SEPARATORS.has(char) ? " " : char;
  }
  return words;
}

/** The words of the script a command runs, through a `bash -c` style wrapper's own quoting. */
function scriptWords(command: string): string {
  const wrapped = SHELL_SCRIPT.exec(command);
  // Inside the wrapper's double quotes a backslash escapes only these, as in unquote.
  const script =
    wrapped === null
      ? command
      : wrapped[1] === '"'
        ? wrapped[2]!.replace(/\\(["\\$`])/g, "$1")
        : wrapped[2]!;
  return unquote(script)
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
const ENDS_SHELL = /(?:^|[\s;&|()<>{}])(?:exit|exec|logout|source|eval|\.)(?=$|[\s;&|()<>{}])/;
const EXPANDED_COMMAND = /(?:^|[;&|(){}])\s*(?:[A-Za-z_]\w*=\S*\s+)*[`$]/;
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

const CHANGES_DIRECTORY =
  /(?:^|[\s;&|()<>{}])(?:cd|pushd|chdir|set-location|sl)(?=$|[\s;&|()<>{}])/i;
const REDIRECTION = /\d*(?:&>>?|<<?|>>?)&?\s*[^\s;&|()<>{}]+/g;

/**
 * Whether a command lands the HEAD of the directory it started in: it changes directory nowhere
 * and runs a landing other than a push of a commit it names.
 */
export const landsInPlace = (command: string): boolean => {
  // `push <commit>` lands the commit it names, whatever the checkout holds.
  if (!landingSubcommands(command).some((subcommand) => subcommand !== "push")) return false;
  // A redirection's target is a file, not a command word: `land>cd` writes to a file named cd.
  return !CHANGES_DIRECTORY.test(scriptWords(command).replace(REDIRECTION, " "));
};
