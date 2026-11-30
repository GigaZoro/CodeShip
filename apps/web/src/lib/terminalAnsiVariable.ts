// A leaf module: the terminal reads these variables, and importing them through the theme
// runtime would pull its server and asset state into every terminal import.
const TERMINAL_ANSI_VARIABLE_PREFIX = "--terminal-ansi-";

export function terminalAnsiVariable(index: number): string {
  return `${TERMINAL_ANSI_VARIABLE_PREFIX}${index}`;
}
