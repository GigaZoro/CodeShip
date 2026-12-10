// `land`, `land-rebased` and `push` each push to main under the landing turn. Node runs the script
// as a command: at the start or after a separator, never as another command's argument, so
// `printf`, `echo` or `grep` that only name it land nothing.
const LAND_INVOCATION =
  /(?:^|[;&|(\n])\s*(?:[A-Za-z_]\w*=\S*\s+)*\S*node(?:\.exe)?\s+\S*landing-turn\.cjs\s+(?:land|land-rebased|push)(?=[\s;&|)]|$)/i;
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
      const next = command[index + 1];
      if (next === "\n" || next === "\r") words += " ";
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
 * Whether a shell command runs the landing script's step that pushes to main, with that step's
 * exit status as the command's own: a later `;`, `|` or `||` step would report its own.
 */
export const invokesLandCommand = (command: string): boolean => {
  const script = SHELL_SCRIPT.exec(command)?.[2] ?? command;
  const words = unquote(script);
  const match = LAND_INVOCATION.exec(words);
  if (match === null) return false;
  const rest = words.slice(match.index + match[0].length).replace(/\d*>&\d*|&>/g, " ");
  const next = rest.search(/[;&|\n]/);
  return next < 0 || rest.startsWith("&&", next);
};
