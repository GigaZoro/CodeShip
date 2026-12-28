// @effect-diagnostics nodeBuiltinImport:off -- The lookup is a native helper run through PowerShell.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isProcessAlive } from "@t3tools/shared/processProbe";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Windows keeps a process's working folder, its program and its open files in use: a folder that
// holds any of them cannot be renamed or removed. Win32_Process does not report working folders,
// and Restart Manager refuses folders and misses them, so the helper reads each process's own.
const holdersSource = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class FolderHolders {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicInformation { public IntPtr ExitStatus, Peb, Affinity, Priority, Id, Parent; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct FindData {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint SizeHigh, SizeLow, Reserved0, Reserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string ShortName;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern uint GetDriveTypeW(string root);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern IntPtr FindFirstFileW(string pattern, out FindData data);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool FindNextFileW(IntPtr h, out FindData data);
  [DllImport("kernel32.dll")]
  static extern bool FindClose(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationFile(SafeFileHandle h, byte[] status, byte[] info, int length, int kind);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr process, int kind, ref BasicInformation info, int size, out int needed);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr process, int kind, out IntPtr info, int size, out int needed);

  const uint ReadAttributes = 0x80, ShareAll = 7, OpenExisting = 3;
  const uint BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
  const uint QueryLimited = 0x1000, VmRead = 0x10, DirectoryAttribute = 0x10, ReparseAttribute = 0x400;
  const int ProcessIdsUsingFile = 47, ProcessWow64Information = 26;
  const int WalkEntryLimit = 200000, WalkMilliseconds = 3000;
  static readonly IntPtr InvalidHandle = new IntPtr(-1);
  static readonly byte[] Status = new byte[16], Ids = new byte[65536];
  static readonly int Self = Process.GetCurrentProcess().Id;

  public static string Find(string[] folders, string[] entries) {
    var holders = new SortedDictionary<int, string>();
    var roots = new List<string>();
    var drives = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var folder in folders) {
      var root = Final(folder);
      if (root == null) continue;
      roots.Add(root);
      drives.Add(Drive(folder));
    }
    if (roots.Count > 0) Scan(roots, drives, holders);
    foreach (var entry in entries) Handles(entry, holders);
    foreach (var folder in folders) Handles(folder, holders);
    if (holders.Count == 0) Walk(folders, holders);
    var output = new StringBuilder();
    foreach (var holder in holders) output.Append(holder.Key).Append('\t').Append(holder.Value).Append('\n');
    return output.ToString();
  }

  public static string FindEnvMarker(string marker) {
    if (String.IsNullOrEmpty(marker)) return "unknown";
    foreach (var process in Process.GetProcesses()) {
      int pid = process.Id;
      process.Dispose();
      if (pid == 0 || pid == 4 || pid == Self) continue;
      IntPtr handle = OpenProcess(QueryLimited | VmRead, false, pid);
      if (handle == IntPtr.Zero) continue;
      try {
        if (EnvHasEntry(handle, marker)) return "alive";
      } finally { CloseHandle(handle); }
    }
    return "dead";
  }

  static int ScanEnvChunk(byte[] buf, int byteCount, StringBuilder current, ref bool prevNull, string marker) {
    for (int i = 0; i + 1 < byteCount; i += 2) {
      char ch = (char)(buf[i] | (buf[i + 1] << 8));
      if (ch == '\0') {
        if (current.Length == 0 && prevNull) return -1;
        if (current.Length > 0) {
          if (String.Equals(current.ToString(), marker, StringComparison.Ordinal)) return 1;
          current.Clear();
        }
        prevNull = true;
      } else {
        prevNull = false;
        if (current.Length < 65536) current.Append(ch);
      }
    }
    return 0;
  }

  static bool EnvHasEntry(IntPtr process, string marker) {
    long envAddr = 0;
    IntPtr peb32;
    int needed;
    if (NtQueryInformationProcess(process, ProcessWow64Information, out peb32, IntPtr.Size, out needed) == 0 &&
        peb32 != IntPtr.Zero) {
      var parameters32 = Read(process, peb32.ToInt64() + 0x10, 4);
      if (parameters32 == null) return false;
      var env32 = Read(process, BitConverter.ToUInt32(parameters32, 0) + 0x48, 4);
      if (env32 == null) return false;
      envAddr = BitConverter.ToUInt32(env32, 0);
    } else if (IntPtr.Size == 8) {
      var basic = new BasicInformation();
      if (NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(basic), out needed) != 0) return false;
      var parameters = Read(process, basic.Peb.ToInt64() + 0x20, 8);
      if (parameters == null) return false;
      var envPtr = Read(process, BitConverter.ToInt64(parameters, 0) + 0x80, 8);
      if (envPtr == null) return false;
      envAddr = BitConverter.ToInt64(envPtr, 0);
    }
    if (envAddr == 0) return false;
    const int pageSize = 4096;
    const int maxBytes = 512 * 1024;
    var current = new StringBuilder();
    bool prevNull = false;
    int offset = 0;
    while (offset < maxBytes) {
      long addr = envAddr + offset;
      int toRead = pageSize - (int)(addr & (pageSize - 1));
      if (toRead < 2) toRead = pageSize;
      if (offset + toRead > maxBytes) toRead = maxBytes - offset;
      var buf = new byte[toRead];
      IntPtr read;
      bool ok = ReadProcessMemory(process, new IntPtr(addr), buf, new IntPtr(toRead), out read);
      int got = (int)read.ToInt64() & ~1;
      if (got < 2) break;
      int status = ScanEnvChunk(buf, got, current, ref prevNull, marker);
      if (status != 0) return status == 1;
      if (!ok) break;
      offset += got;
    }
    return false;
  }

  static void Scan(List<string> roots, HashSet<string> drives, IDictionary<int, string> holders) {
    var resolvable = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
    foreach (var process in Process.GetProcesses()) {
      int pid = process.Id;
      process.Dispose();
      if (pid == 0 || pid == 4 || pid == Self) continue;
      IntPtr handle = OpenProcess(QueryLimited | VmRead, false, pid);
      if (handle == IntPtr.Zero) continue;
      try {
        string image = Image(handle);
        if (Inside(WorkingFolder(handle), roots, drives, resolvable) ||
            (image != null && Inside(Parent(image), roots, drives, resolvable)))
          holders[pid] = image != null ? Path.GetFileName(image) : Name(pid);
      } finally { CloseHandle(handle); }
    }
  }

  static bool Inside(string path, List<string> roots, HashSet<string> drives, Dictionary<string, bool> resolvable) {
    if (String.IsNullOrEmpty(path)) return false;
    string drive = Drive(path);
    if (drive.Length == 0) return false;
    bool ok;
    if (!resolvable.TryGetValue(drive, out ok)) {
      // Opening a path on a disconnected network drive can stall for many seconds.
      uint type = GetDriveTypeW(drive.EndsWith("\\") ? drive : drive + "\\");
      ok = drives.Contains(drive) || (type >= 2 && type != 4);
      resolvable[drive] = ok;
    }
    if (!ok) return false;
    string final = Final(path);
    if (final == null) return false;
    foreach (var root in roots)
      if (final.StartsWith(root, StringComparison.OrdinalIgnoreCase)) return true;
    return false;
  }

  // Open files inside the folder hold it too. Only when nothing else does, look for them.
  static void Walk(string[] folders, IDictionary<int, string> holders) {
    var watch = Stopwatch.StartNew();
    var pending = new Queue<string>(folders);
    int visited = 0;
    while (pending.Count > 0) {
      string directory = pending.Dequeue();
      FindData data;
      IntPtr find = FindFirstFileW(Extended(directory) + "\\*", out data);
      if (find == InvalidHandle) continue;
      try {
        do {
          if (data.Name == "." || data.Name == "..") continue;
          if (++visited > WalkEntryLimit || watch.ElapsedMilliseconds > WalkMilliseconds) return;
          string entry = directory + "\\" + data.Name;
          Handles(entry, holders);
          if ((data.Attributes & (DirectoryAttribute | ReparseAttribute)) == DirectoryAttribute) pending.Enqueue(entry);
        } while (FindNextFileW(find, out data));
      } finally { FindClose(find); }
    }
  }

  static void Handles(string path, IDictionary<int, string> holders) {
    using (var file = CreateFileW(Extended(path), ReadAttributes, ShareAll, IntPtr.Zero, OpenExisting,
        BackupSemantics | OpenReparsePoint, IntPtr.Zero)) {
      if (file.IsInvalid) return;
      if (NtQueryInformationFile(file, Status, Ids, Ids.Length, ProcessIdsUsingFile) != 0) return;
      int count = BitConverter.ToInt32(Ids, 0), width = IntPtr.Size;
      for (int i = 0; i < count && width * (i + 2) <= Ids.Length; i++) {
        int pid = (int)(width == 8 ? BitConverter.ToInt64(Ids, width * (i + 1)) : BitConverter.ToInt32(Ids, width * (i + 1)));
        if (pid > 0 && pid != Self && !holders.ContainsKey(pid)) holders[pid] = Name(pid);
      }
    }
  }

  static string Name(int pid) {
    IntPtr handle = OpenProcess(QueryLimited, false, pid);
    if (handle != IntPtr.Zero) {
      try {
        string image = Image(handle);
        if (image != null) return Path.GetFileName(image);
      } finally { CloseHandle(handle); }
    }
    try {
      using (var process = Process.GetProcessById(pid)) return process.ProcessName;
    } catch (ArgumentException) {
      return "exited";
    } catch (InvalidOperationException) {
      return "exited";
    }
  }

  static string Image(IntPtr process) {
    int size = 32768;
    var name = new StringBuilder(size);
    return QueryFullProcessImageNameW(process, 0, name, ref size) ? name.ToString() : null;
  }

  static byte[] Read(IntPtr process, long address, int size) {
    var buffer = new byte[size];
    IntPtr read;
    return ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), out read) &&
      read.ToInt64() == size ? buffer : null;
  }

  static string Text(IntPtr process, int length, long address) {
    if (length <= 0 || length > 65534 || (length & 1) != 0) return null;
    var bytes = Read(process, address, length);
    return bytes == null ? null : Encoding.Unicode.GetString(bytes);
  }

  // The working folder is RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath, read from the PEB.
  static string WorkingFolder(IntPtr process) {
    IntPtr peb32;
    int needed;
    if (NtQueryInformationProcess(process, ProcessWow64Information, out peb32, IntPtr.Size, out needed) == 0 &&
        peb32 != IntPtr.Zero) {
      var parameters32 = Read(process, peb32.ToInt64() + 0x10, 4);
      if (parameters32 == null) return null;
      var folder32 = Read(process, BitConverter.ToUInt32(parameters32, 0) + 0x24, 8);
      return folder32 == null ? null : Text(process, BitConverter.ToUInt16(folder32, 0), BitConverter.ToUInt32(folder32, 4));
    }
    if (IntPtr.Size != 8) return null;
    var basic = new BasicInformation();
    if (NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(basic), out needed) != 0) return null;
    var parameters = Read(process, basic.Peb.ToInt64() + 0x20, 8);
    if (parameters == null) return null;
    var folder = Read(process, BitConverter.ToInt64(parameters, 0) + 0x38, 16);
    return folder == null ? null : Text(process, BitConverter.ToUInt16(folder, 0), BitConverter.ToInt64(folder, 8));
  }

  // Resolves short names, junctions and case, so "RUNNER~1" matches "runneradmin".
  static string Final(string path) {
    using (var handle = CreateFileW(path, ReadAttributes, ShareAll, IntPtr.Zero, OpenExisting, BackupSemantics, IntPtr.Zero)) {
      if (handle.IsInvalid) return null;
      var final = new StringBuilder(32768);
      uint length = GetFinalPathNameByHandleW(handle, final, (uint)final.Capacity, 0);
      return length == 0 || length >= final.Capacity ? null : final.ToString().TrimEnd('\\') + "\\";
    }
  }

  static string Extended(string path) {
    path = path.Replace('/', '\\');
    return path.StartsWith("\\\\") ? path : "\\\\?\\" + path;
  }

  static string Drive(string path) {
    try { return Path.GetPathRoot(path) ?? ""; }
    catch (ArgumentException) { return ""; }
    catch (NotSupportedException) { return ""; }
    catch (PathTooLongException) { return ""; }
  }

  static string Parent(string path) {
    try { return Path.GetDirectoryName(path); }
    catch (ArgumentException) { return null; }
    catch (PathTooLongException) { return null; }
  }
}
`;

// Output is base64 so image names survive the console code page.
const bootstrap = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())))
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($null -ne $request.envMarker -and $request.envMarker -ne '') {
  $result = [FolderHolders]::FindEnvMarker([string]$request.envMarker)
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($result)))
} else {
  $holders = [FolderHolders]::Find([string[]]@($request.folders), [string[]]@($request.entries))
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($holders)))
}
`;

// PowerShell's cold start and Add-Type take seconds on a loaded machine; the scan itself, well under one.
export const FolderHoldersLookupTimeout = Context.Reference<Duration.Duration>(
  "t3/process/FolderHoldersLookupTimeout",
  { defaultValue: () => Duration.seconds(60) },
);
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_IMAGE_LENGTH = 260;
const MAX_NAMED_HOLDERS = 5;
const MAX_CAUSE_DEPTH = 8;
// libuv reports a sharing violation as EBUSY and an access denied as EPERM; a folder whose
// entries another process still has open for deletion is reported ENOTEMPTY.
const IN_USE_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
// A held worktree's release is retried every minute, and each lookup starts PowerShell and
// compiles the helper, so one folder is looked up at most once in this period.
const LOOKUP_REUSE_MS = 10 * 60_000;
const MAX_REUSED_LOOKUPS = 64;

const FolderHolder = Schema.Struct({ pid: Schema.Number, image: Schema.String });
type FolderHolder = typeof FolderHolder.Type;

const recentLookups = new Map<
  string,
  { readonly at: number; readonly holders: ReadonlyArray<FolderHolder> }
>();

const recentLookup = (key: string) => {
  const lookup = recentLookups.get(key);
  return lookup !== undefined && performance.now() - lookup.at < LOOKUP_REUSE_MS
    ? lookup.holders
    : undefined;
};

const rememberLookup = (key: string, holders: ReadonlyArray<FolderHolder>) => {
  const now = performance.now();
  for (const [folders, lookup] of recentLookups) {
    if (now - lookup.at >= LOOKUP_REUSE_MS) recentLookups.delete(folders);
  }
  const oldest = recentLookups.keys().next();
  if (!oldest.done && recentLookups.size >= MAX_REUSED_LOOKUPS) recentLookups.delete(oldest.value);
  recentLookups.set(key, { at: now, holders });
};

class WindowsFolderHoldersError extends Schema.TaggedError<WindowsFolderHoldersError>()(
  "WindowsFolderHoldersError",
  {
    reason: Schema.Literals(["lookup-failed", "malformed-output"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not look up the processes holding a folder (${this.reason}).`;
  }
}

export class FolderInUseError extends Schema.TaggedError<FolderInUseError>()("FolderInUseError", {
  path: Schema.String,
  holders: Schema.Array(FolderHolder),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not remove '${this.path}': ${formatFolderHolders(this.holders)}.`;
  }
}

const collectInUsePaths = (value: unknown, depth: number, paths: Set<string>): boolean => {
  if (depth > MAX_CAUSE_DEPTH || typeof value !== "object" || value === null) return false;
  let inUse = false;
  if ("code" in value && typeof value.code === "string" && IN_USE_CODES.has(value.code)) {
    inUse = true;
    if ("path" in value && typeof value.path === "string") paths.add(value.path);
  }
  const viaReason = "reason" in value && collectInUsePaths(value.reason, depth + 1, paths);
  const viaCause = "cause" in value && collectInUsePaths(value.cause, depth + 1, paths);
  return inUse || viaReason || viaCause;
};

/** The paths a failed removal names as in use, or `undefined` when it failed for another reason. */
export const inUsePaths = (error: unknown): ReadonlyArray<string> | undefined => {
  const paths = new Set<string>();
  return collectInUsePaths(error, 0, paths) ? [...paths] : undefined;
};

/** Parses the helper's base64 `pid<TAB>image` lines; `undefined` when the output is not that. */
export const parseFolderHolders = (output: string): ReadonlyArray<FolderHolder> | undefined => {
  const encoded = output.trim();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return undefined;
  const holders: FolderHolder[] = [];
  for (const line of Buffer.from(encoded, "base64").toString("utf8").split("\n")) {
    if (line === "") continue;
    const match = /^(\d{1,10})\t(.*)$/.exec(line);
    const pid = Number(match?.[1]);
    if (!match || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
    // Program names reach logs and chat messages.
    const image = match[2]!.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, MAX_IMAGE_LENGTH);
    holders.push({ pid, image: image === "" ? "unknown" : image });
  }
  return holders;
};

export const formatFolderHolders = (holders: ReadonlyArray<FolderHolder>): string => {
  const named = holders
    .slice(0, MAX_NAMED_HOLDERS)
    .map(({ pid, image }) => `${image} (pid ${pid})`)
    .join(", ");
  const more = holders.length - MAX_NAMED_HOLDERS;
  return `in use by ${named}${more > 0 ? ` and ${more} more` : ""}`;
};

// PowerShell 5.1 reads redirected stdin in the console code page.
const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );

const runLookupPayload = (env: NodeJS.ProcessEnv, payload: Record<string, unknown>) =>
  Effect.callback<string, WindowsFolderHoldersError>((resume, signal) => {
    let settled = false;
    const settle = (result: Effect.Effect<string, WindowsFolderHoldersError>) => {
      if (settled) return;
      settled = true;
      resume(result);
    };
    const child = NodeChildProcess.execFile(
      windowsPowerShellPath(env),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(bootstrap, "utf16le").toString("base64"),
      ],
      { windowsHide: true, signal, maxBuffer: MAX_OUTPUT_BYTES },
      (error, stdout) =>
        settle(
          error
            ? Effect.fail(new WindowsFolderHoldersError({ reason: "lookup-failed", cause: error }))
            : Effect.succeed(stdout),
        ),
    );
    child.stdin?.on("error", (cause) =>
      settle(Effect.fail(new WindowsFolderHoldersError({ reason: "lookup-failed", cause }))),
    );
    // The C# source exceeds CreateProcess's command-line limit once encoded as UTF-16.
    child.stdin?.end(`${Buffer.from(holdersSource).toString("base64")}\n${asciiJson(payload)}`);
  }).pipe(
    (lookup) =>
      Effect.flatMap(FolderHoldersLookupTimeout, (timeout) => Effect.timeout(lookup, timeout)),
    Effect.catchIf(Cause.isTimeoutError, (cause) =>
      Effect.fail(new WindowsFolderHoldersError({ reason: "lookup-failed", cause })),
    ),
  );

const runLookup = (
  env: NodeJS.ProcessEnv,
  folders: ReadonlyArray<string>,
  entries: ReadonlyArray<string>,
) => runLookupPayload(env, { folders, entries });

/**
 * Checks whether any live user-mode Windows process carries an exact `NAME=VALUE` entry in its
 * PEB environment block (catching detached descendants and orphaned grandchildren).
 */
export const hasWindowsEnvMarkerProcess = Effect.fn("WindowsFolderHolders.hasEnvMarker")(function* (
  marker: string,
  env: NodeJS.ProcessEnv,
) {
  const output = yield* runLookupPayload(env, { envMarker: marker }).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const encoded = output.trim();
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return "unknown" as const;
  const decoded = Buffer.from(encoded, "base64").toString("utf8").trim();
  return decoded === "alive"
    ? ("alive" as const)
    : decoded === "dead"
      ? ("dead" as const)
      : ("unknown" as const);
});

const lookUpFolderHolders = Effect.fn("WindowsFolderHolders.lookUp")(function* (
  folders: ReadonlyArray<string>,
  entries: ReadonlyArray<string>,
) {
  const output = yield* runLookup(yield* HostProcess.Environment, folders, entries);
  const holders = parseFolderHolders(output);
  if (holders === undefined) {
    return yield* new WindowsFolderHoldersError({ reason: "malformed-output" });
  }
  return holders;
});

/**
 * When Windows refused to remove `folders` because something was using them, finds and logs
 * the pids and programs of the processes working in them, run from them or with entries open
 * there; command lines are left out, as they can carry secrets. A recent answer is reused, less
 * the holders that have exited, until it is ten minutes old or all of them have.
 */
export const folderHoldersOf = Effect.fn("WindowsFolderHolders.of")(function* (
  folders: ReadonlyArray<string>,
  error: unknown,
) {
  // The real host, not a simulated platform: the lookup runs Windows' own PowerShell.
  if (HostProcess.Platform.defaultValue() !== "win32") return [];
  const entries = inUsePaths(error);
  if (entries === undefined) return [];
  const key = folders.join("\0");
  const recent = recentLookup(key);
  if (recent !== undefined) {
    const running = recent.filter(({ pid }) => isProcessAlive(pid));
    // An answer whose holders have all exited no longer says what holds the folder now.
    if (running.length > 0 || recent.length === 0) return running;
  }
  const holders = yield* lookUpFolderHolders(folders, entries).pipe(
    Effect.catch((lookupError) =>
      Effect.logWarning("Could not look up the processes holding a folder", {
        folders,
        error: lookupError,
      }).pipe(Effect.as<ReadonlyArray<FolderHolder>>([])),
    ),
  );
  rememberLookup(key, holders);
  if (holders.length > 0) {
    yield* Effect.logWarning("Windows refused to remove a folder that processes hold", {
      folders,
      holders,
    });
  }
  return holders;
});

/** For a removal's failure: names the processes that hold `folder`, or keeps `error` as is. */
export const failNamingFolderHolders =
  (folder: string) =>
  <E>(error: E): Effect.Effect<never, E | FolderInUseError> =>
    folderHoldersOf([folder], error).pipe(
      Effect.flatMap((holders) =>
        Effect.fail<E | FolderInUseError>(
          holders.length === 0
            ? error
            : new FolderInUseError({ path: folder, holders, cause: error }),
        ),
      ),
    );
