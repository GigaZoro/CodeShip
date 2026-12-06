export const claudeExecutable = process.env.CLAUDE_BIN ?? "claude";

/** Only these reach the CLI, so no API key, token or provider override can replace the login. */
export function claudeEnv(configDir: string): Record<string, string> {
  const inherited = Object.fromEntries(
    [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "SystemRoot",
      "TMPDIR",
      "TEMP",
      "LANG",
    ]
      .map((key) => [key, process.env[key]] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
  );
  return { ...inherited, CLAUDE_CONFIG_DIR: configDir, DISABLE_AUTOUPDATER: "1" };
}
