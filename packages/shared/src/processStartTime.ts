// Effect-free with relative imports: the service launcher and the pre-install worktree setup use it.
// A live pid is a record's owner only if it started before the record was written.
import { windowsPowerShellPath } from "./windowsSystem.ts";

// PowerShell's cold start alone can take several seconds on a busy Windows host; a probe that
// times out reads as a live owner, so the limit is sized for that start, not for the query.
export const PROCESS_START_TIME_TIMEOUT_MS = 30_000;

export const processStartTimeCommand = (
  pid: number,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
) => {
  const windows = platform === "win32";
  return {
    command: windows ? windowsPowerShellPath(hostEnv) : "ps",
    args: windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ]
      : ["-p", String(pid), "-o", "lstart="],
    env: { LC_ALL: "C", TZ: "UTC" },
  };
};

// ps reports whole seconds. Unknown identity (no output) stays conservative.
export const processStartedBeforeRecord = (
  output: string | undefined,
  recordedAt: number,
  platform: NodeJS.Platform,
): boolean => {
  if (output === undefined) return true;
  const trimmed = output.trim();
  const startedAt = Date.parse(platform === "win32" ? trimmed : `${trimmed} UTC`);
  return !Number.isFinite(startedAt) || startedAt <= recordedAt + 1_000;
};
