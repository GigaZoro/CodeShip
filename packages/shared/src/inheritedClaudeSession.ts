/**
 * What a Claude Code session (CLI or Claude Desktop) exports to everything it starts. A `claude` that
 * inherits them joins that session, skips the folder settings it read, or refuses to run nested.
 * User configuration such as `CLAUDE_CONFIG_DIR` or `CLAUDE_CODE_USE_BEDROCK` is not listed.
 */
const INHERITED_CLAUDE_SESSION_VARIABLES = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
]);

/** Deletes the launching Claude session's variables from `environment`, ignoring case as Windows does. */
export function removeInheritedClaudeSession(environment: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(environment)) {
    if (INHERITED_CLAUDE_SESSION_VARIABLES.has(name.toUpperCase())) delete environment[name];
  }
}
