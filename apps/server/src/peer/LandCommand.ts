// `land`, `land-rebased` and `push` each push to main under the landing turn. Node runs the script
// as a whole step, so `printf`, `echo` or `grep` that only name it land nothing.
const LAND_STEP =
  /^(?:[A-Za-z_]\w*=\S*\s+)*\S*node(?:\.exe)?\s+\S*landing-turn\.cjs\s+(?:land|land-rebased|push)(?:\s+\d*>>?\s*\S+)*$/i;
/** How far up its delegating chats a change looks for the one it lands through; real chains are one or two deep. */
export const LANDING_UNIT_MAX_DEPTH = 8;
// A shell started on one quoted script, as Codex and `bash -c` run commands.
const SHELL_SCRIPT =
  /^\s*\S*(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-\w*c(?:ommand)?\s+(['"])([\s\S]*)\1\s*$/i;
const SEPARATORS = new Set([";", "&", "|", "(", ")", "\n"]);

/**
 * The words a shell runs, without their quoting: quotes and escapes go, and a separator inside
 * quotes is only text.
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
      }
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

/**
 * Whether a shell command's success proves the landing script's push to main ran and succeeded:
 * the script runs in the command's last `;` list, joined to its other steps only by `&&`, so the
 * list's exit status, which is the command's, fails whenever the landing does.
 */
export const invokesLandCommand = (command: string): boolean => {
  const script = SHELL_SCRIPT.exec(command)?.[2] ?? command;
  const words = unquote(script)
    .replace(/\d*>&\d+|&>>?/g, " ")
    .replace(/[\s;]+$/, "");
  const lists = words.split(/[;\n]/);
  const last = lists.pop() ?? "";
  // An earlier list that exits ends the command before the landing runs.
  if (lists.some((list) => /(?:^|\s)exit(?:\s|$)/.test(list))) return false;
  const steps = last.split("&&");
  if (steps.some((step) => /[|&()]/.test(step))) return false;
  return steps.some((step) => LAND_STEP.test(step.trim()));
};
