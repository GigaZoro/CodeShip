// Effect-free so the standalone service launcher can use it.

/**
 * Windows ignores the case of a variable's name, but a copy of `process.env` keeps the case its
 * parent process used, such as the capitals of Git Bash. An empty variable counts as not set.
 */
export const windowsVariable = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const upperName = name.toUpperCase();
  return Object.entries(env).find(([key, value]) => value && key.toUpperCase() === upperName)?.[1];
};

export const windowsRoot = (env: NodeJS.ProcessEnv) =>
  windowsVariable(env, "SystemRoot") ?? windowsVariable(env, "windir") ?? String.raw`C:\Windows`;

/** Windows system tools are run by absolute path, independent of PATH and the working directory. */
export const windowsSystem32Path = (env: NodeJS.ProcessEnv, executable: string) =>
  `${windowsRoot(env)}\\System32\\${executable}`;

export const windowsPowerShellPath = (env: NodeJS.ProcessEnv) =>
  windowsSystem32Path(env, String.raw`WindowsPowerShell\v1.0\powershell.exe`);
