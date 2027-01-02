// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Worktree setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import { sanitizeDisplayPath, windowsSetupHost } from "./windows-worktree-files.ts";

// Kept local because apps/desktop/tsconfig.json includes scripts/lib without packages/shared sources.
const windowsSystem32Path = (env: NodeJS.ProcessEnv, executable: string) =>
  `${env.SystemRoot || env.SYSTEMROOT || env.windir || String.raw`C:\Windows`}\\System32\\${executable}`;

const windowsPowerShellPath = (env: NodeJS.ProcessEnv) =>
  windowsSystem32Path(env, String.raw`WindowsPowerShell\v1.0\powershell.exe`);

/** Upper bound on a best-effort Windows file-holder lookup so it never noticeably delays setup. */
export const WINDOWS_HOLDER_LOOKUP_TIMEOUT_MS = 10_000;
const MIN_WINDOWS_HOLDER_LOOKUP_MS = 1_000;
const MAX_HOLDER_PATHS = 4;
const MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Caps diagnostic holder lookups to a quarter of the remaining retry budget (at most 10 s),
 * returning 0 when too little time remains so diagnostics never starve a retry or cleanup.
 */
export const windowsHolderLookupBudgetMs = (remainingMs: number): number => {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0;
  const share = Math.floor(remainingMs / 4);
  return share < MIN_WINDOWS_HOLDER_LOOKUP_MS
    ? 0
    : Math.min(WINDOWS_HOLDER_LOOKUP_TIMEOUT_MS, share);
};

interface WindowsFileHolder {
  readonly pid: number;
  readonly name?: string | undefined;
  readonly app?: string | undefined;
  readonly service?: string | undefined;
}

interface WindowsFileHolderResult {
  readonly path: string;
  readonly holders: readonly WindowsFileHolder[];
}

interface QueryWindowsFileHoldersOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

// Written in C# 5 syntax for Windows PowerShell 5.1 (.NET Framework 4.x) Add-Type compilation.
const fileHoldersCSharp = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class FileHolders {
  const int RmRebootReasonNone = 0;
  const int ErrorMoreData = 234;
  const int CchRmMaxAppName = 255;
  const int CchRmMaxSvcName = 63;
  const int FileProcessIdsUsingFileInformation = 47;
  const int StatusInfoLengthMismatch = unchecked((int)0xC0000004);
  const int StatusBufferOverflow = unchecked((int)0x80000005);
  const uint FileReadAttributes = 0x80;
  const uint ShareReadWriteDelete = 0x7;
  const uint OpenExisting = 3;
  const uint FileFlagBackupSemantics = 0x02000000;
  const uint FileFlagOpenReparsePoint = 0x00200000;
  const uint ProcessQueryLimitedInformation = 0x1000;

  [StructLayout(LayoutKind.Sequential)]
  struct FileTime {
    public int Low;
    public int High;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct RmUniqueProcess {
    public int ProcessId;
    public FileTime ProcessStartTime;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct RmProcessInfo {
    public RmUniqueProcess Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CchRmMaxAppName + 1)]
    public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CchRmMaxSvcName + 1)]
    public string ServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint SessionId;
    [MarshalAs(UnmanagedType.Bool)]
    public bool Restartable;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IoStatusBlock {
    public IntPtr Status;
    public IntPtr Information;
  }

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int RmStartSession(out uint sessionHandle, int sessionFlags, StringBuilder sessionKey);

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int RmRegisterResources(
    uint sessionHandle,
    uint fileCount,
    string[] fileNames,
    uint appCount,
    IntPtr applications,
    uint serviceCount,
    IntPtr serviceNames
  );

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int RmGetList(
    uint sessionHandle,
    out uint needed,
    ref uint count,
    [In, Out] RmProcessInfo[] affectedApps,
    ref uint rebootReasons
  );

  [DllImport("rstrtmgr.dll", ExactSpelling = true)]
  static extern int RmEndSession(uint sessionHandle);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(
    string fileName,
    uint access,
    uint share,
    IntPtr security,
    uint disposition,
    uint flags,
    IntPtr template
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool QueryFullProcessImageNameW(
    IntPtr process,
    int flags,
    StringBuilder name,
    ref int size
  );

  [DllImport("ntdll.dll", ExactSpelling = true)]
  static extern int NtQueryInformationFile(
    SafeFileHandle fileHandle,
    out IoStatusBlock ioStatusBlock,
    byte[] fileInformation,
    int length,
    int fileInformationClass
  );

  sealed class HolderInfo {
    public int Pid;
    public string Name;
    public string App;
    public string Service;
  }

  static void AppendJsonString(StringBuilder sb, string value) {
    sb.Append('"');
    if (value != null) {
      for (int i = 0; i < value.Length; i++) {
        char c = value[i];
        if (c == '"' || c == '\\') {
          sb.Append('\\');
          sb.Append(c);
        } else if (c < 0x20 || c > 0x7e) {
          sb.Append("\\u");
          sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
        } else {
          sb.Append(c);
        }
      }
    }
    sb.Append('"');
  }

  static string ResolveProcessName(int pid) {
    IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
    if (handle != IntPtr.Zero) {
      try {
        int size = 32768;
        var image = new StringBuilder(size);
        if (QueryFullProcessImageNameW(handle, 0, image, ref size) && size > 0) {
          return Path.GetFileName(image.ToString());
        }
      } catch {
      } finally {
        CloseHandle(handle);
      }
    }
    try {
      using (var process = Process.GetProcessById(pid)) {
        return process.ProcessName;
      }
    } catch {
      return null;
    }
  }

  static void AddHolder(
    Dictionary<int, HolderInfo> byPid,
    List<HolderInfo> ordered,
    int pid,
    string app,
    string service
  ) {
    HolderInfo entry;
    if (!byPid.TryGetValue(pid, out entry)) {
      entry = new HolderInfo();
      entry.Pid = pid;
      entry.Name = ResolveProcessName(pid);
      byPid[pid] = entry;
      ordered.Add(entry);
    }
    if (String.IsNullOrEmpty(entry.App) && !String.IsNullOrEmpty(app)) entry.App = app;
    if (String.IsNullOrEmpty(entry.Service) && !String.IsNullOrEmpty(service)) entry.Service = service;
  }

  static void QueryRestartManager(
    string rmPath,
    int selfPid,
    Dictionary<int, HolderInfo> byPid,
    List<HolderInfo> ordered
  ) {
    uint session = 0;
    var key = new StringBuilder(Guid.NewGuid().ToString("N"), 64);
    if (RmStartSession(out session, 0, key) != 0) return;
    try {
      string[] resources = new string[] { rmPath };
      if (RmRegisterResources(session, 1, resources, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return;
      uint needed = 0;
      uint count = 0;
      uint reasons = RmRebootReasonNone;
      int result = RmGetList(session, out needed, ref count, null, ref reasons);
      int attempts = 0;
      while (result == ErrorMoreData && needed > 0 && needed <= 4096 && attempts < 3) {
        attempts++;
        count = needed;
        var infos = new RmProcessInfo[count];
        result = RmGetList(session, out needed, ref count, infos, ref reasons);
        if (result == 0) {
          for (int i = 0; i < count; i++) {
            int pid = infos[i].Process.ProcessId;
            if (pid <= 0 || pid == selfPid) continue;
            AddHolder(byPid, ordered, pid, infos[i].AppName, infos[i].ServiceShortName);
          }
          break;
        }
      }
    } finally {
      RmEndSession(session);
    }
  }

  static void QueryNtProcessIds(
    string rmPath,
    int selfPid,
    Dictionary<int, HolderInfo> byPid,
    List<HolderInfo> ordered
  ) {
    string extended = rmPath.StartsWith(@"\\?\", StringComparison.Ordinal) ? rmPath : @"\\?\" + rmPath;
    using (
      SafeFileHandle handle = CreateFileW(
        extended,
        FileReadAttributes,
        ShareReadWriteDelete,
        IntPtr.Zero,
        OpenExisting,
        FileFlagBackupSemantics | FileFlagOpenReparsePoint,
        IntPtr.Zero
      )
    ) {
      if (handle == null || handle.IsInvalid) return;
      int size = 4096;
      for (int attempt = 0; attempt < 5; attempt++) {
        var buffer = new byte[size];
        IoStatusBlock iosb;
        int status = NtQueryInformationFile(
          handle,
          out iosb,
          buffer,
          buffer.Length,
          FileProcessIdsUsingFileInformation
        );
        if (status == StatusInfoLengthMismatch || status == StatusBufferOverflow) {
          size = size * 2;
          continue;
        }
        if (status < 0) return;
        int ptrSize = IntPtr.Size;
        if (buffer.Length < ptrSize) return;
        long countLong = ptrSize == 8 ? BitConverter.ToInt64(buffer, 0) : BitConverter.ToUInt32(buffer, 0);
        int maxEntries = (buffer.Length - ptrSize) / ptrSize;
        int count = countLong > maxEntries ? maxEntries : (int)countLong;
        for (int i = 0; i < count; i++) {
          int offset = ptrSize + i * ptrSize;
          long rawPid = ptrSize == 8 ? BitConverter.ToInt64(buffer, offset) : BitConverter.ToUInt32(buffer, offset);
          if (rawPid <= 0 || rawPid > int.MaxValue) continue;
          int pid = (int)rawPid;
          if (pid == selfPid) continue;
          AddHolder(byPid, ordered, pid, null, null);
        }
        return;
      }
    }
  }

  public static void Run(string[] paths) {
    try {
      int selfPid = 0;
      try {
        using (var current = Process.GetCurrentProcess()) { selfPid = current.Id; }
      } catch {
        selfPid = 0;
      }
      var sb = new StringBuilder(256);
      sb.Append("{\"ok\":true,\"results\":[");
      bool firstResult = true;
      if (paths != null) {
        int limit = Math.Min(paths.Length, ${MAX_HOLDER_PATHS});
        for (int i = 0; i < limit; i++) {
          string raw = paths[i];
          if (String.IsNullOrEmpty(raw)) continue;
          string rmPath = raw.StartsWith(@"\\?\", StringComparison.Ordinal) ? raw.Substring(4) : raw;
          if (rmPath.Length < 3 || rmPath[1] != ':') continue;
          try { rmPath = Path.GetFullPath(rmPath); } catch { }
          var byPid = new Dictionary<int, HolderInfo>();
          var ordered = new List<HolderInfo>();
          try { QueryRestartManager(rmPath, selfPid, byPid, ordered); } catch { }
          try { QueryNtProcessIds(rmPath, selfPid, byPid, ordered); } catch { }
          if (!firstResult) sb.Append(',');
          firstResult = false;
          sb.Append("{\"path\":");
          AppendJsonString(sb, rmPath);
          sb.Append(",\"holders\":[");
          for (int h = 0; h < ordered.Count; h++) {
            if (h > 0) sb.Append(',');
            var holder = ordered[h];
            sb.Append("{\"pid\":");
            sb.Append(holder.Pid.ToString(CultureInfo.InvariantCulture));
            if (!String.IsNullOrEmpty(holder.Name)) {
              sb.Append(",\"name\":");
              AppendJsonString(sb, holder.Name);
            }
            if (!String.IsNullOrEmpty(holder.App)) {
              sb.Append(",\"app\":");
              AppendJsonString(sb, holder.App);
            }
            if (!String.IsNullOrEmpty(holder.Service)) {
              sb.Append(",\"service\":");
              AppendJsonString(sb, holder.Service);
            }
            sb.Append('}');
          }
          sb.Append("]}");
        }
      }
      sb.Append("]}");
      Console.Out.Write(sb.ToString());
      Console.Out.Write('\n');
      Console.Out.Flush();
    } catch {
      Console.Out.Write("{\"ok\":false}\n");
      Console.Out.Flush();
    }
  }
}
`;

const holderBootstrapScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())))
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
[FileHolders]::Run([string[]]$inputData.paths)
} catch {
  [Console]::Write('{"ok":false}' + [char]10)
}
`;

const stripAnsi = (value: string) =>
  value.replace(/\x1b\[[0-9:;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "");

const busyOrImportHint =
  /failed to import\b|\bEBUSY\b|\bos error (?:32|33)\b|sharing violation|lock violation|being used by another process|resource busy/i;

const normalizeQuotedWindowsPath = (candidate: string): string | undefined => {
  const trimmed = candidate.trim();
  if (trimmed.length < 4 || trimmed.length > 4_096) return undefined;
  const unprefixed = trimmed.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, "");
  if (!/^[a-z]:[\\/]/i.test(unprefixed)) return undefined;
  const rest = unprefixed.slice(2);
  if (/[<>|?*:\x00-\x1f]/.test(rest)) return undefined;
  const normalized = unprefixed.slice(0, 2) + rest.replaceAll("/", "\\").replace(/\\+/g, "\\");
  return normalized.length > 3 ? normalized : undefined;
};

const extractQuotedWindowsPathsFromLine = (line: string): string[] => {
  const paths: string[] = [];
  const pattern = /"([^"\r\n]+)"|'([^'\r\n]+)'/g;
  for (const match of line.matchAll(pattern)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const normalized = normalizeQuotedWindowsPath(raw);
    if (normalized) paths.push(normalized);
  }
  return paths;
};

/**
 * Best-effort extraction of local Windows file paths mentioned in a failed install or sealing error
 * for Restart Manager holder logging. Never decides retryability.
 */
export const extractWindowsFailurePaths = (output: string): string[] => {
  if (!output) return [];
  const clean = stripAnsi(output);
  if (!busyOrImportHint.test(clean)) return [];

  const lines = clean.split(/\r?\n/);
  const seen = new Set<string>();
  const collected: string[] = [];
  const addFromLine = (line: string) => {
    for (const candidate of extractQuotedWindowsPathsFromLine(line)) {
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push(candidate);
      if (collected.length >= MAX_HOLDER_PATHS) return true;
    }
    return false;
  };

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (busyOrImportHint.test(line) && addFromLine(line)) return collected;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (addFromLine(lines[i]!)) return collected;
  }
  return collected;
};

const formatWindowsFileHolder = (holder: WindowsFileHolder) => {
  const name = holder.name ? sanitizeDisplayPath(holder.name) : undefined;
  const app = holder.app ? sanitizeDisplayPath(holder.app) : undefined;
  const service = holder.service ? sanitizeDisplayPath(holder.service) : undefined;
  const details = [`pid ${holder.pid}`];
  if (name) {
    if (
      app &&
      app.toLowerCase() !== name.toLowerCase() &&
      app.toLowerCase() !== `${name.toLowerCase()}.exe`
    ) {
      details.push(`app ${JSON.stringify(app)}`);
    }
    if (service) details.push(`service ${service}`);
    return `${name} (${details.join(", ")})`;
  }
  if (app) {
    if (service) details.push(`service ${service}`);
    return `${app} (${details.join(", ")})`;
  }
  if (service) return `${service} (pid ${holder.pid})`;
  return `pid ${holder.pid}`;
};

const parseHolderResponse = (raw: string): WindowsFileHolderResult[] | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.ok !== true || !Array.isArray(record.results)) return null;

  const results: WindowsFileHolderResult[] = [];
  for (const item of record.results) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.path !== "string" ||
      entry.path.length === 0 ||
      !Array.isArray(entry.holders)
    ) {
      return null;
    }
    const holders: WindowsFileHolder[] = [];
    for (const rawHolder of entry.holders) {
      if (typeof rawHolder !== "object" || rawHolder === null || Array.isArray(rawHolder)) {
        return null;
      }
      const h = rawHolder as Record<string, unknown>;
      if (typeof h.pid !== "number" || !Number.isInteger(h.pid) || h.pid <= 0) return null;
      holders.push({
        pid: h.pid,
        ...(typeof h.name === "string" && h.name.length > 0 ? { name: h.name } : {}),
        ...(typeof h.app === "string" && h.app.length > 0 ? { app: h.app } : {}),
        ...(typeof h.service === "string" && h.service.length > 0 ? { service: h.service } : {}),
      });
    }
    results.push({ path: entry.path, holders });
  }
  return results;
};

const withWindowsPowerShellModulePath = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const modulePath = windowsSystem32Path(env, String.raw`WindowsPowerShell\v1.0\Modules`);
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "PSMODULEPATH") continue;
    next[key] = value;
  }
  next.PSModulePath = modulePath;
  return next;
};

const encodeAsciiJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );

/**
 * Queries Windows Restart Manager (with NtQueryInformationFile fallback) for processes holding the
 * given file paths. Bounded in time, aborts immediately on `signal`, and never throws.
 */
export const queryWindowsFileHolders = (
  paths: readonly string[],
  options: QueryWindowsFileHoldersOptions = {},
): Promise<WindowsFileHolderResult[] | null> =>
  new Promise((resolve) => {
    const uniquePaths: string[] = [];
    const seen = new Set<string>();
    for (const candidate of paths) {
      if (!candidate) continue;
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      uniquePaths.push(candidate);
      if (uniquePaths.length >= MAX_HOLDER_PATHS) break;
    }
    const { signal, timeoutMs = WINDOWS_HOLDER_LOOKUP_TIMEOUT_MS } = options;
    if (!windowsSetupHost || uniquePaths.length === 0 || signal?.aborted || timeoutMs <= 0) {
      resolve(null);
      return;
    }

    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(
        windowsPowerShellPath(process.env),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(holderBootstrapScript, "utf16le").toString("base64"),
        ],
        {
          env: withWindowsPowerShellModulePath(process.env),
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    let stdout = "";
    let stdoutBytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: WindowsFileHolderResult[] | null, killChild = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (killChild) {
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      }
      resolve(result);
    };

    const onAbort = () => finish(null, true);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(null, true), timeoutMs);

    child.on("error", () => finish(null));
    child.stdin?.on("error", () => finish(null, true));
    child.stdout?.on("error", () => finish(null, true));
    child.stderr?.on("error", () => finish(null, true));
    child.stderr?.resume();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const text = chunk.toString();
      stdoutBytes += Buffer.byteLength(text);
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        finish(null, true);
        return;
      }
      stdout += text;
    });
    child.on("close", (code, exitSignal) => {
      if (settled) return;
      if (exitSignal || code !== 0) {
        finish(null);
        return;
      }
      finish(parseHolderResponse(stdout));
    });

    try {
      child.stdin?.end(
        Buffer.from(fileHoldersCSharp).toString("base64") +
          "\n" +
          encodeAsciiJson({ paths: uniquePaths }),
      );
    } catch {
      finish(null, true);
    }
  });

interface LogWindowsFileHoldersOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly write?: ((text: string) => void) | undefined;
}

/**
 * Logs which Windows process(es) held the named file(s) on stderr. Never throws and never delays
 * setup past its bounded lookup timeout.
 */
export const logWindowsFileHolders = async (
  paths: readonly string[],
  options: LogWindowsFileHoldersOptions = {},
): Promise<void> => {
  const {
    signal,
    timeoutMs,
    write = (text: string) => {
      process.stderr.write(text);
    },
  } = options;
  if (
    !windowsSetupHost ||
    paths.length === 0 ||
    signal?.aborted ||
    (timeoutMs !== undefined && timeoutMs <= 0)
  ) {
    return;
  }
  const results = await queryWindowsFileHolders(paths, { signal, timeoutMs });
  if (signal?.aborted) return;
  if (results === null) {
    const names = paths.slice(0, MAX_HOLDER_PATHS).map(sanitizeDisplayPath).join(", ");
    write(`Could not inspect Windows file holder for ${names}.\n`);
    return;
  }
  let loggedAny = false;
  for (const result of results) {
    if (result.holders.length === 0) continue;
    loggedAny = true;
    const summary = result.holders.map(formatWindowsFileHolder).join(", ");
    write(`Windows file holder for ${sanitizeDisplayPath(result.path)}: ${summary}\n`);
  }
  if (!loggedAny && results.length > 0) {
    const names = results.map((result) => sanitizeDisplayPath(result.path)).join(", ");
    write(`No Windows process still held ${names} when checked.\n`);
  }
};
