import type * as FileSystem from "effect/FileSystem";

// Without it, Windows PowerShell 5.1 reads a script in the ANSI code page, which changes what the
// script holds outside that page, such as a command's text or folder.
const UTF8_BOM = "\uFEFF";

/** Writes a script for Windows PowerShell; `t3code/no-raw-powershell-script-write` keeps every `.ps1` here. */
export const writePowerShellScript = (
  fileSystem: FileSystem.FileSystem,
  scriptPath: string,
  text: string,
) => fileSystem.writeFileString(scriptPath, `${UTF8_BOM}${text}`);
