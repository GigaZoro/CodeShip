// `land`, `land-rebased` and `push` each push to main under the landing turn. Node runs the script
// as a command: at the start, after a separator or a shell's `-c`, never as another command's
// argument, so `printf`, `echo` or `grep` that only name it land nothing.
const LAND_INVOCATION =
  /(?:^|[;&|(\n]|\s-\w*c)\s*(?:[A-Za-z_]\w*=\S*\s+)*\S*node(?:\.exe)?\s+\S*landing-turn\.cjs\s+(?:land|land-rebased|push)(?=[\s;&|)]|$)/i;

/** Whether a shell command runs the landing script's step that pushes to main. */
export const invokesLandCommand = (command: string): boolean =>
  // Quotes, escapes and line continuations split words without changing what runs.
  LAND_INVOCATION.test(command.replace(/\\\r?\n/g, " ").replace(/['"\\]/g, ""));
