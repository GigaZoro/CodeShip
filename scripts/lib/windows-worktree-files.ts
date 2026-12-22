// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Worktree setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { CheckFix } from "./check-error.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Setup runs before workspace dependencies are available.
export const windowsSetupHost = NodeOS.platform() === "win32";

const readyMarker = "ready\n";
const maxDisplayPathLength = 360;
const pathPrefixLength = 140;
const pathSuffixLength = maxDisplayPathLength - pathPrefixLength - "...".length;

// NTFS exposes streams and reparse tags on the entry itself when opened without traversal.
const worktreeFiles = String.raw`
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public static class WorktreeFiles {
  const uint Directory = 0x10, FileAttributeTemporary = 0x100, Reparse = 0x400;
  // FILE_ATTRIBUTE_TEMPORARY only hints delayed write-back and is set on pnpm workspace state.
  const uint SafeAttributes = Directory | Reparse | FileAttributeTemporary | 0x02 | 0x20 | 0x80;
  const uint SafeDirectoryAttributes = SafeAttributes & ~FileAttributeTemporary;
  const uint Junction = 0xa0000003, Symlink = 0xa000000c;
  const int FileStreamInfo = 7, FileAttributeTagInfo = 9, FileEaInformation = 7;
  const int FileBasicInfo = 0, FileIdInfo = 18, FileDispositionInfoEx = 21;
  const uint Delete = 0x10000, DispositionDelete = 1, PosixSemantics = 2, IgnoreReadOnly = 0x10;
  const uint ReadControl = 0x20000, ReadAttributes = 0x80, ReadEa = 8;
  const uint ShareReadWrite = 3, OpenExisting = 3, BackupSemanticsAndOpenReparse = 0x02200000;
  const uint OwnerAndDacl = 5, DaclAutoInherit = 1;

  [StructLayout(LayoutKind.Sequential)]
  struct GenericMapping {
    public uint Read, Write, Execute, All;
  }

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
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int kind, byte[] buffer, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int kind, ref uint flags, int length);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationFile(SafeFileHandle h, IntPtr status, out int result, int length, int kind);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetKernelObjectSecurity(SafeFileHandle h, uint info, byte[] descriptor, int length,
    out int needed);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreatePrivateObjectSecurityEx(byte[] parent, IntPtr creator, out IntPtr result,
    IntPtr objectType, bool directory, uint flags, IntPtr token, ref GenericMapping mapping);
  [DllImport("advapi32.dll")]
  static extern bool DestroyPrivateObjectSecurity(ref IntPtr descriptor);
  [DllImport("advapi32.dll")]
  static extern int GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern IntPtr FindFirstFileW(string pattern, out FindData data);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool FindNextFileW(IntPtr h, out FindData data);
  [DllImport("kernel32.dll")]
  static extern bool FindClose(IntPtr h);

  sealed class Refusal : Exception {
    public readonly string Check;
    public readonly uint Bits;

    public Refusal(string check, int code = 0, uint bits = 0) : base(check) {
      Check = check + (code == 0 ? "" : "/" + code.ToString(CultureInfo.InvariantCulture));
      Bits = bits;
    }

    public string ToJson(string entryPath) {
      var sb = new System.Text.StringBuilder(128);
      sb.Append("{\"check\":");
      AppendJsonString(sb, Check);
      if (Bits != 0) {
        sb.Append(",\"bits\":");
        sb.Append(Bits.ToString(CultureInfo.InvariantCulture));
      }
      sb.Append(",\"path\":");
      AppendJsonString(sb, ShortenPath(entryPath));
      sb.Append('}');
      return sb.ToString();
    }
  }

  static string ShortenPath(string value) {
    if (value.Length == 0) return ".";
    if (value.Length <= ${maxDisplayPathLength}) return value;
    return value.Substring(0, ${pathPrefixLength}) + "..." + value.Substring(value.Length - ${pathSuffixLength});
  }

  static void AppendJsonString(System.Text.StringBuilder sb, string value) {
    sb.Append('"');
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
    sb.Append('"');
  }

  static void Require(bool ok, string check, int code = 0, uint bits = 0) {
    if (!ok) throw new Refusal(check, code, bits);
  }

  public static string Run(string root, string[] links, string[] modules, bool privateStage, string[] targets, bool noWriters, string removeStageId, string finished) {
    Scan scan = null;
    try {
      var drive = new DriveInfo(Path.GetPathRoot(root));
      Require(drive.DriveType == DriveType.Fixed && drive.DriveFormat == "NTFS", "volume");
      using (var user = WindowsIdentity.GetCurrent()) {
        scan = new Scan(links, modules, privateStage, targets, user, noWriters);
        try { scan.Root(root, removeStageId, finished); }
        finally { Marshal.FreeHGlobal(scan.Status); }
      }
      return "verified";
    } catch (Exception error) {
      var refusal = error as Refusal ?? new Refusal("native-inspection");
      return refusal.ToJson(scan == null ? "." : scan.CurrentPath);
    }
  }

  sealed class Scan {
    readonly HashSet<string> Links, Modules;
    readonly HashSet<string> Targets, Ancestors;
    readonly bool PrivateStage, NoWriters;
    readonly SecurityIdentifier Owner;
    readonly IntPtr Token;
    readonly byte[] Buffer = new byte[65536];
    public readonly IntPtr Status = Marshal.AllocHGlobal(2 * IntPtr.Size);
    int Count;
    ulong StageId;
    long Finished;
    public string CurrentPath = ".";

    public Scan(string[] links, string[] modules, bool privateStage, string[] targets, WindowsIdentity user, bool noWriters) {
      NoWriters = noWriters;
      Links = new HashSet<string>(links, StringComparer.Ordinal);
      Modules = new HashSet<string>(modules, StringComparer.Ordinal);
      PrivateStage = privateStage;
      if (targets != null) {
        Targets = new HashSet<string>(targets, StringComparer.OrdinalIgnoreCase);
        Ancestors = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var target in targets) {
          for (int slash = target.LastIndexOf('/'); slash >= 0; slash = target.LastIndexOf('/', slash - 1))
            Ancestors.Add(target.Substring(0, slash));
        }
      }
      Owner = user.Owner;
      Token = user.Token;
    }

    SafeFileHandle Open(string path, uint access, bool readOnly = false) {
      var handle = CreateFileW(path, readOnly ? access | 1u : access, readOnly ? 1u : ShareReadWrite, IntPtr.Zero, OpenExisting,
        BackupSemanticsAndOpenReparse, IntPtr.Zero);
      if (handle.IsInvalid) {
        int error = Marshal.GetLastWin32Error();
        handle.Dispose();
        Require(false, "open-entry", error);
      }
      return handle;
    }

    uint ReadAttributesAndTag(SafeFileHandle handle, out uint tag) {
      Require(GetFileInformationByHandleEx(handle, FileAttributeTagInfo, Buffer, Buffer.Length),
        "read-attributes", Marshal.GetLastWin32Error());
      tag = BitConverter.ToUInt32(Buffer, 4);
      return BitConverter.ToUInt32(Buffer, 0);
    }

    RawSecurityDescriptor ReadSecurity(SafeFileHandle handle) {
      int needed;
      Require(GetKernelObjectSecurity(handle, OwnerAndDacl, Buffer, Buffer.Length, out needed),
        "read-security", Marshal.GetLastWin32Error());
      return new RawSecurityDescriptor(Buffer, 0);
    }

    public void Root(string root, string removeStageId, string finished) {
      if (!String.IsNullOrEmpty(removeStageId))
        Require(UInt64.TryParse(removeStageId, out StageId) && StageId != 0, "stage-id");
      if (!String.IsNullOrEmpty(finished)) {
        Require(Int64.TryParse(finished, out Finished) && Finished > 0, "stage-time");
        Finished += new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).ToFileTimeUtc();
      }
      const string extended = @"\\?\";
      CurrentPath = "..";
      using (var parent = Open(extended + Path.GetDirectoryName(root), ReadControl | ReadAttributes)) {
        uint tag;
        Require((ReadAttributesAndTag(parent, out tag) & (Directory | Reparse)) == Directory,
          "reparse-parent");
        Entry(extended + root, "", false, Targets == null, 0, StageId == 0 ? ReadSecurity(parent) : null);
      }
    }

    void CheckSecurity(RawSecurityDescriptor entry, RawSecurityDescriptor parent, bool directory) {
      var acl = entry.DiscretionaryAcl;
      Require(Owner.Equals(entry.Owner), "entry-owner");
      Require(acl != null && (entry.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0,
        "acl-inheritance");
      bool allInherited = true;
      foreach (GenericAce ace in acl) allInherited &= (ace.AceFlags & AceFlags.Inherited) != 0;
      if (allInherited) return;
      Require((entry.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) == 0,
        "explicit-ace");

      // Older NTFS DACLs can contain inherited entries without INHERITED_ACE.
      // Accept that representation only when it matches Windows' inheritance calculation.
      var parentBytes = new byte[parent.BinaryLength];
      parent.GetBinaryForm(parentBytes, 0);
      var mapping = new GenericMapping { Read = 0x120089, Write = 0x120116,
        Execute = 0x1200a0, All = 0x1f01ff };
      IntPtr expected;
      Require(CreatePrivateObjectSecurityEx(parentBytes, IntPtr.Zero, out expected, IntPtr.Zero,
        directory, DaclAutoInherit, Token, ref mapping), "derive-acl", Marshal.GetLastWin32Error());
      try {
        int length = GetSecurityDescriptorLength(expected);
        Require(length > 0 && length <= Buffer.Length, "derived-acl-size");
        Marshal.Copy(expected, Buffer, 0, length);
        var inherited = new RawSecurityDescriptor(Buffer, 0).DiscretionaryAcl;
        Require(inherited != null && inherited.Revision == acl.Revision && inherited.Count == acl.Count,
          "explicit-ace");
        for (int i = 0; i < acl.Count; i++) {
          inherited[i].AceFlags &= ~AceFlags.Inherited;
          Require(acl[i].Equals(inherited[i]), "explicit-ace");
        }
      } finally { DestroyPrivateObjectSecurity(ref expected); }
    }

    void Entry(string path, string relative, bool insideModules, bool selected, int depth, RawSecurityDescriptor parent) {
      CurrentPath = relative;
      Require(depth < 128 && ++Count <= 2000000, "inspection-limit");
      if (StageId != 0) {
        RemoveEntry(path, relative, depth);
        return;
      }
      using (var handle = Open(path, ReadControl | ReadAttributes | ReadEa, NoWriters && Targets.Contains(relative))) {
        uint tag;
        uint attrs = ReadAttributesAndTag(handle, out tag);
        bool directory = (attrs & Directory) != 0, reparse = (attrs & Reparse) != 0;
        uint refused = attrs & ~(directory ? SafeDirectoryAttributes : SafeAttributes);
        Require(!reparse || depth > 0, "reparse-root", bits: refused);
        Require(refused == 0, "unsupported-attributes", bits: refused);
        if (reparse)
          Require(depth > 0 && (tag == Junction && directory || tag == Symlink) &&
            (PrivateStage || insideModules || Links.Contains(relative)), "reparse-point");
        else
          insideModules = insideModules || Modules.Contains(relative);

        if (GetFileInformationByHandleEx(handle, FileStreamInfo, Buffer, Buffer.Length)) {
          Require(BitConverter.ToInt32(Buffer, 0) == 0 && BitConverter.ToInt32(Buffer, 4) == 14 &&
            System.Text.Encoding.Unicode.GetString(Buffer, 24, 14) == "::$DATA", "private-stream");
        } else {
          int error = Marshal.GetLastWin32Error();
          Require((directory || reparse) && error == 38, "read-streams", error); // ERROR_HANDLE_EOF
        }
        int eaSize;
        int eaStatus = NtQueryInformationFile(handle, Status, out eaSize, 4, FileEaInformation);
        Require(eaStatus == 0, "read-extended-attributes", eaStatus);
        Require(eaSize == 0, "private-extended-attributes");
        var security = ReadSecurity(handle);
        CheckSecurity(security, parent, directory);
        if (directory && !reparse)
          Children(path, relative, insideModules, selected || Targets.Contains(relative), depth, security);
      }
    }

    // Keep each ancestor open without delete sharing. A reparse point is a leaf, and
    // deletion acts on the very handle inspected, even for read-only store hardlinks.
    void RemoveEntry(string path, string relative, int depth) {
      using (var handle = Open(path, Delete | ReadAttributes)) {
        uint tag;
        uint attrs = ReadAttributesAndTag(handle, out tag);
        bool directory = (attrs & (Directory | Reparse)) == Directory;
        if (depth == 0) {
          Require(directory && GetFileInformationByHandleEx(handle, FileIdInfo, Buffer, Buffer.Length)
            && BitConverter.ToUInt64(Buffer, 8) == StageId, "stage-changed");
        }
        // Partial removal changes directory write times, but cannot create new entries.
        if (Finished != 0)
          Require(GetFileInformationByHandleEx(handle, FileBasicInfo, Buffer, Buffer.Length)
            && BitConverter.ToInt64(Buffer, 0) <= Finished
            && (directory || BitConverter.ToInt64(Buffer, 16) <= Finished), "stage-entry-changed");
        if (directory) Children(path, relative, false, true, depth, null);
        uint flags = DispositionDelete | PosixSemantics | IgnoreReadOnly;
        Require(SetFileInformationByHandle(handle, FileDispositionInfoEx, ref flags, 4),
          "remove-entry", Marshal.GetLastWin32Error());
      }
    }

    void Children(string path, string relative, bool insideModules, bool selected, int depth, RawSecurityDescriptor parent) {
      FindData data;
      var find = FindFirstFileW(path + @"\*", out data);
      if (find == new IntPtr(-1)) {
        int error = Marshal.GetLastWin32Error();
        Require(error == 2, "open-directory", error); // ERROR_FILE_NOT_FOUND for an empty directory
        return;
      }
      try {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        do {
          string name = data.Name;
          if (name == "." || name == "..") continue;
          string child = relative.Length == 0 ? name : relative + "/" + name;
          if (!selected && !Targets.Contains(child) && !Ancestors.Contains(child)) continue;
          CurrentPath = child;
          Require(names.Add(name) && !name.EndsWith(".") && !name.EndsWith(" ") && !name.Contains("\ufffd"),
            "ambiguous-entry-name");
          Entry(path + @"\" + name, child, insideModules, selected, depth + 1, parent);
          CurrentPath = relative;
        } while (FindNextFileW(find, out data));
        int error = Marshal.GetLastWin32Error();
        Require(error == 18, "enumerate-directory", error); // ERROR_NO_MORE_FILES
      } finally { FindClose(find); }
    }
  }
}
`;

const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())))
[Console]::Write("ready" + [char]10)
[Console]::Out.Flush()
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$targets = if ($null -eq $inputData.targets) { $null } else { ,([string[]]$inputData.targets) }
[Console]::Write([WorktreeFiles]::Run($inputData.root, [string[]]$inputData.links, [string[]]$inputData.modules, $inputData.privateStage, $targets, $inputData.noWriters, $inputData.removeStageId, $inputData.finished))
} catch {
  [Console]::Write('powershell-bootstrap')
}
`;

const timedOutCheck = "scan-timeout";
const accessDenied = "5"; // ERROR_ACCESS_DENIED
// ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION
const writerErrors: ReadonlySet<string | undefined> = new Set(["2", "3", "32", "33"]);
const inspectionCheckPattern = /^[a-z-]{1,40}(?:\/-?\d{1,10})?$/;

const sanitizeDisplayPath = (value: string) => {
  const escaped = value.replace(
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return escaped.length <= maxDisplayPathLength
    ? escaped
    : `${escaped.slice(0, pathPrefixLength)}...${escaped.slice(-pathSuffixLength)}`;
};

const formatInspectionDetail = (check: string, refusedAttributes?: number, entryPath?: string) => {
  let detail = check;
  if (refusedAttributes !== undefined) detail += ` 0x${refusedAttributes.toString(16)}`;
  if (entryPath !== undefined) detail += ` at ${entryPath}`;
  return detail;
};

type WindowsWorktreeRefusal = {
  readonly check: string;
  readonly refusedAttributes?: number;
  readonly entryPath?: string;
};

const parseInspectionRefusal = (result: string): WindowsWorktreeRefusal => {
  if (result === "powershell-bootstrap") return { check: result };
  if (!result.startsWith("{") || !result.endsWith("}")) return { check: "incomplete-result" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return { check: "incomplete-result" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { check: "incomplete-result" };
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "check" && key !== "bits" && key !== "path") {
      return { check: "incomplete-result" };
    }
  }
  const { check, bits, path } = record;
  if (typeof check !== "string" || check === "verified" || !inspectionCheckPattern.test(check)) {
    return { check: "incomplete-result" };
  }
  if (
    bits !== undefined &&
    (typeof bits !== "number" || !Number.isInteger(bits) || bits <= 0 || bits > 0xffffffff)
  ) {
    return { check: "incomplete-result" };
  }
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    (check === "unsupported-attributes" && bits === undefined)
  ) {
    return { check: "incomplete-result" };
  }
  return {
    check,
    ...(bits !== undefined ? { refusedAttributes: bits } : {}),
    entryPath: path,
  };
};

const inspectionFix = (check: string): CheckFix => {
  const [name, nativeError] = check.split("/");
  switch (name) {
    case "private-stream":
      return { clearing: "alternate data streams" };
    case "private-extended-attributes":
      return { clearing: "extended attributes" };
    case "acl-inheritance":
    case "explicit-ace":
      return { clearing: "access rules that its folder does not pass on" };
    case "unsupported-attributes":
      return { clearing: "unsupported file attributes" };
    case "entry-owner":
      return { code: "EPERM" };
    case "inspection-limit":
      return { code: "E2BIG" };
    case "ambiguous-entry-name":
      return { code: "EINVAL" };
    case "local-ntfs-required":
    case "volume":
      return { code: "ENOTSUP" };
    case "powershell-process":
    case "powershell-bootstrap":
    case "powershell-input":
    case "incomplete-result":
    case "native-inspection":
      return { tool: "Windows PowerShell" };
    default:
      if (nativeError === accessDenied) return { code: "EACCES" };
      return writerErrors.has(nativeError) ? {} : { code: "EIO" };
  }
};

// @effect-diagnostics-next-line extendsNativeError:off - runs before workspace dependencies are installed without an Effect runtime.
export class WindowsWorktreeInspectionError extends Error {
  readonly check: string;
  readonly detail: string;
  /** The same text under the name `checkError` uses: `detail` is already safe to show. */
  readonly safeReason: string;
  readonly entryPath?: string;
  readonly refusedAttributes?: number;
  readonly clearing?: string;
  readonly tool?: string;
  readonly code?: string;

  constructor(
    check: string,
    options?: {
      readonly entryPath?: string | undefined;
      readonly refusedAttributes?: number | undefined;
    },
  ) {
    const entryPath =
      options?.entryPath === undefined ? undefined : sanitizeDisplayPath(options.entryPath);
    const refusedAttributes = options?.refusedAttributes;
    const detail = formatInspectionDetail(check, refusedAttributes, entryPath);
    super(`Windows worktree inspection failed (${detail})`);
    this.check = check;
    this.detail = detail;
    this.safeReason = detail;
    if (entryPath !== undefined) this.entryPath = entryPath;
    if (refusedAttributes !== undefined) this.refusedAttributes = refusedAttributes;
    Object.assign(this, inspectionFix(check));
    if (check === timedOutCheck) this.name = "TimeoutError";
  }
}

const runWindowsWorktreeFiles = (
  root: string,
  options: {
    links?: readonly string[];
    modules?: readonly string[];
    privateStage?: boolean;
    targets?: readonly string[];
    noWriters?: boolean;
    scanTimeoutMs?: number;
    signal?: AbortSignal;
  },
  removeStageId?: bigint,
  finishedNs?: bigint,
) =>
  new Promise<void>((resolve, reject) => {
    const systemRoot = process.env.SystemRoot;
    if (!windowsSetupHost || !systemRoot || !/^[a-z]:\\/i.test(root)) {
      reject(new WindowsWorktreeInspectionError("local-ntfs-required"));
      return;
    }
    let scanTimer: ReturnType<typeof setTimeout> | undefined;
    const child = NodeChildProcess.execFile(
      NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(inspect, "utf16le").toString("base64"),
      ],
      { windowsHide: true, signal: options.signal, timeout: 600_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        clearTimeout(scanTimer);
        const hasReady = stdout.startsWith(readyMarker);
        const result = hasReady ? stdout.slice(readyMarker.length) : stdout;
        if (error)
          reject(
            new WindowsWorktreeInspectionError(error.killed ? timedOutCheck : "powershell-process"),
          );
        else if (stdout !== readyMarker + "verified") {
          const refusal = hasReady
            ? parseInspectionRefusal(result)
            : result === "powershell-bootstrap"
              ? { check: result }
              : { check: "incomplete-result" };
          reject(new WindowsWorktreeInspectionError(refusal.check, refusal));
        } else resolve();
      },
    );
    const { links = [], modules = [], privateStage = false, targets } = options;
    // PowerShell 5.1 can read redirected stdin in the console codepage.
    const payload = JSON.stringify({
      root,
      links,
      modules,
      privateStage,
      targets,
      noWriters: options.noWriters,
      removeStageId: removeStageId?.toString(),
      finished: finishedNs === undefined ? undefined : (finishedNs / 100n).toString(),
    }).replace(
      /[^\x20-\x7e]/g,
      (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
    );
    child.stdin?.on("error", () => reject(new WindowsWorktreeInspectionError("powershell-input")));
    // The full native source exceeds CreateProcess's command-line limit when encoded as UTF-16.
    child.stdin?.write(Buffer.from(worktreeFiles).toString("base64") + "\n");
    let preamble = "";
    const onOutput = (chunk: Buffer | string) => {
      preamble += chunk.toString();
      if (preamble.length < readyMarker.length) return;
      child.stdout?.off("data", onOutput);
      if (preamble !== readyMarker) return;
      // PowerShell startup and Add-Type can dominate the wall time on a busy host.
      if (options.scanTimeoutMs !== undefined) {
        scanTimer = setTimeout(() => {
          reject(new WindowsWorktreeInspectionError(timedOutCheck));
          child.kill();
        }, options.scanTimeoutMs);
      }
      child.stdin?.end(payload);
    };
    child.stdout?.on("data", onOutput);
  });

export const checkWindowsWorktreeFiles = (
  root: string,
  options: Parameters<typeof runWindowsWorktreeFiles>[1] = {},
) => runWindowsWorktreeFiles(root, options);

export const removeWindowsDependencyStage = (stage: string, id: bigint, finishedNs?: bigint) =>
  runWindowsWorktreeFiles(stage, {}, id, finishedNs);
