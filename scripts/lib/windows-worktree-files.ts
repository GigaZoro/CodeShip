// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Worktree setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { CheckFix } from "./check-error.ts";
import { SETUP_HEARTBEAT_MS, SETUP_STEP_LIMIT_MS } from "./worktree-setup-progress.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Setup runs before workspace dependencies are available.
export const windowsSetupHost = NodeOS.platform() === "win32";

/** Minimum sustained throughput (entries/s) used to derive a walk's scan budget from expected entries. */
export const WINDOWS_WALK_MIN_RATE_PER_SEC = 442;
const WINDOWS_WALK_MAX_ENTRIES = 2_000_000;
const WINDOWS_WALK_BUDGET_FLOOR_MS = 60_000;
const WINDOWS_WALK_DEFAULT_WORKERS = 12;
const WINDOWS_WALK_MAX_WORKERS = 16;
const WINDOWS_WALK_HOST_WORKER_CAP = 16;
const MAX_LINE_BYTES = 16 * 1024;

const readyMarker = "ready";
const maxDisplayPathLength = 360;
const pathPrefixLength = 140;
const pathSuffixLength = maxDisplayPathLength - pathPrefixLength - "...".length;

export interface WindowsWorktreeProgress {
  readonly type: "progress" | "done";
  readonly entries: number;
  readonly rate: number;
  readonly elapsedMs: number;
  readonly workers: number;
  readonly maxWorkers: number;
  readonly activeWalkers: number;
  readonly peakInFlight: number;
  readonly openDirs: number;
  readonly peakOpenDirs: number;
  readonly queueDepth: number;
  readonly avgOpenMs: number;
  readonly cpuMs: number;
  readonly projectedTotalMs?: number | undefined;
  readonly projectedOverrunMs?: number | undefined;
}

interface WindowsWorktreeWalkLimits {
  readonly scanTimeoutMs?: number | undefined;
  /** Bounds PowerShell's start-up and the walk together; one setup step when omitted. */
  readonly totalTimeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly maxWorkers?: number | undefined;
  /** The permit folder under LocalApplicationData that concurrent walks share. */
  readonly hostConcurrencyNamespace?: string | undefined;
  /** The most workers all walks in that namespace may run at once (1 to 16, default 16). */
  readonly hostWorkerCap?: number | undefined;
  readonly progressIntervalMs?: number | undefined;
  readonly expectedEntries?: number | undefined;
  readonly onProgress?: ((event: WindowsWorktreeProgress) => void) | undefined;
}

interface WindowsWorktreeWalkOptions extends WindowsWorktreeWalkLimits {
  readonly links?: readonly string[] | undefined;
  readonly modules?: readonly string[] | undefined;
  readonly privateStage?: boolean | undefined;
  readonly targets?: readonly string[] | undefined;
  readonly noWriters?: boolean | undefined;
}

interface WindowsWorktreeRemovalOptions extends WindowsWorktreeWalkLimits {
  readonly ordinaryTree?: boolean | undefined;
  readonly expectedVolumeSerial?: bigint | undefined;
  readonly keepGitFile?: boolean | undefined;
}

// NTFS exposes streams and reparse tags on the entry itself when opened without traversal.
// Written in C# 5 syntax for Windows PowerShell 5.1 (.NET Framework 4.x) Add-Type compilation.
const worktreeFiles = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class WorktreeFiles {
  const uint Directory = 0x10, FileAttributeTemporary = 0x100, Reparse = 0x400;
  // FILE_ATTRIBUTE_TEMPORARY only hints delayed write-back and is set on pnpm workspace state.
  const uint SafeAttributes = Directory | Reparse | FileAttributeTemporary | 0x02 | 0x20 | 0x80;
  const uint SafeDirectoryAttributes = SafeAttributes & ~FileAttributeTemporary;
  const uint Junction = 0xa0000003, Symlink = 0xa000000c;
  const int FileBasicInfo = 0, FileStandardInfo = 1, FileStreamInfo = 7, FileAttributeTagInfo = 9;
  const int FileDispositionInfo = 4, FileFullDirectoryInfo = 14, FileIdInfo = 18, FileDispositionInfoEx = 21;
  const int NtFileEaInformation = 7;
  const uint FileListDirectory = 0x1, ReadEa = 0x8, ReadAttributes = 0x80;
  const uint Delete = 0x10000, ReadControl = 0x20000, Synchronize = 0x100000;
  const uint GenericRead = 0x80000000u, GenericWrite = 0x40000000u;
  const uint DispositionDelete = 1, PosixSemantics = 2, IgnoreReadOnly = 0x10;
  const uint ShareNone = 0, ShareRead = 1, ShareReadWrite = 3, ShareDelete = 4;
  const uint OpenExisting = 3;
  const uint FileOpen = 1, FileOpenIf = 3;
  const uint FileAttributeNormal = 0x80, FileAttributeReadOnly = 1, WriteAttributes = 0x100;
  const uint BackupSemanticsAndOpenReparse = 0x02200000;
  const uint ObjCaseInsensitive = 0x40;
  const uint FileDirectoryFile = 0x1, FileSynchronousIoNonalert = 0x20, FileNonDirectoryFile = 0x40;
  const uint FileOpenForBackupIntent = 0x4000, FileOpenReparsePoint = 0x200000;
  const uint OwnerAndDacl = 5, DaclAutoInherit = 1;
  // Read/execute/sync rights allowed on inherited ACEs without checking parent write grants.
  const uint ReadOnlyAccessMask = 0xA01200A9u;
  const int MaxEntries = ${WINDOWS_WALK_MAX_ENTRIES}, MaxDepth = 128, MaxSecurityBufferBytes = 1024 * 1024;
  const int DefaultWorkers = ${WINDOWS_WALK_DEFAULT_WORKERS};
  const int MaxAllowedWorkers = ${WINDOWS_WALK_MAX_WORKERS};
  const int DefaultHostWorkerCap = ${WINDOWS_WALK_HOST_WORKER_CAP};
  const int HostWalkerPresenceSlots = 16;
  const long EpochFileTime = 116444736000000000L;
  // Cross-session host-wide lock directory under the user's LocalApplicationData (shared across
  // interactive, RDP, SSH, and Session 0 contexts without requiring SeCreateGlobalPrivilege).
  const string DefaultPermitNamespace = "CodeShipWorktreeWalkPermitV1";

  [StructLayout(LayoutKind.Sequential)]
  struct GenericMapping {
    public uint Read, Write, Execute, All;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct UnicodeString {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ObjectAttributes {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IoStatusBlock {
    public IntPtr Status;
    public IntPtr Information;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int kind, byte[] buffer, int length);
  [StructLayout(LayoutKind.Sequential)]
  struct FileInformation {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle h, out FileInformation info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int kind, ref uint flags, int length);
  [StructLayout(LayoutKind.Sequential)]
  struct BasicInformation {
    public long Created, Accessed, Written, Changed;
    public uint Attributes;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int kind, ref BasicInformation info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern SafeFileHandle ReOpenFile(SafeFileHandle original, uint access, uint share, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool GetVolumeInformationByHandleW(SafeFileHandle h, IntPtr volumeName, int volumeNameSize,
    out uint volumeSerial, out uint maxComponentLength, out uint fileSystemFlags,
    StringBuilder fileSystemName, int fileSystemNameSize);
  [DllImport("ntdll.dll", ExactSpelling = true)]
  static extern int NtCreateFile(out IntPtr handle, uint access, ref ObjectAttributes oa,
    out IoStatusBlock iosb, IntPtr allocationSize, uint fileAttributes, uint share,
    uint createDisposition, uint createOptions, IntPtr eaBuffer, uint eaLength);
  [DllImport("ntdll.dll", ExactSpelling = true)]
  static extern int NtOpenFile(out IntPtr handle, uint access, ref ObjectAttributes oa,
    out IoStatusBlock iosb, uint share, uint options);
  [DllImport("ntdll.dll", ExactSpelling = true)]
  static extern int NtQueryInformationFile(SafeFileHandle h, out IoStatusBlock status,
    out int result, int length, int kind);
  [DllImport("ntdll.dll", ExactSpelling = true)]
  static extern uint RtlNtStatusToDosError(int status);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetKernelObjectSecurity(SafeFileHandle h, uint info, byte[] descriptor, int length,
    out int needed);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreatePrivateObjectSecurityEx(byte[] parent, IntPtr creator, out IntPtr result,
    IntPtr objectType, bool directory, uint flags, IntPtr token, ref GenericMapping mapping);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool DestroyPrivateObjectSecurity(ref IntPtr descriptor);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern int GetSecurityDescriptorLength(IntPtr descriptor);

  sealed class Refusal : Exception {
    public readonly string Check;
    public readonly uint Bits;
    public readonly bool HardStop;

    public Refusal(string check, int code = 0, uint bits = 0, bool hardStop = false) : base(check) {
      Check = check + (code == 0 ? "" : "/" + code.ToString(CultureInfo.InvariantCulture));
      Bits = bits;
      HardStop = hardStop;
    }

    public string ToJson(string entryPath) {
      var sb = new StringBuilder(160);
      sb.Append("{\"type\":\"refusal\",\"check\":");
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
    if (String.IsNullOrEmpty(value)) return ".";
    if (value.Length <= ${maxDisplayPathLength}) return value;
    return value.Substring(0, ${pathPrefixLength}) + "..." + value.Substring(value.Length - ${pathSuffixLength});
  }

  static void AppendJsonString(StringBuilder sb, string value) {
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

  static void WriteLine(string line) {
    Console.Out.Write(line);
    Console.Out.Write('\n');
    Console.Out.Flush();
  }

  static void Require(bool ok, string check, int code = 0, uint bits = 0, bool hardStop = false) {
    if (!ok) throw new Refusal(check, code, bits, hardStop);
  }

  public static bool ShouldSampleLatencyWindow(long pendingSamples, long elapsedMs) {
    return (pendingSamples >= 32 && elapsedMs >= 500) ||
      (pendingSamples >= 8 && elapsedMs >= 2000);
  }

  public static int AdjustLatencyCap(int currentCap, int maxWorkers, double avgOpenMs) {
    int floor = Math.Min(maxWorkers, 4);
    if (avgOpenMs > 80.0) {
      return Math.Max(Math.Min(maxWorkers, 2), currentCap - 2);
    }
    if (avgOpenMs > 30.0) {
      return Math.Max(floor, currentCap - 2);
    }
    if (avgOpenMs < 15.0 && currentCap < maxWorkers) {
      return Math.Min(maxWorkers, currentCap + 1);
    }
    return currentCap;
  }

  static void UpdateMax(ref int target, int candidate) {
    int current = Volatile.Read(ref target);
    while (candidate > current) {
      int prev = Interlocked.CompareExchange(ref target, candidate, current);
      if (prev == current) return;
      current = prev;
    }
  }

  static string SanitizeNamespace(string value) {
    if (String.IsNullOrEmpty(value) || value.Length > 64) return DefaultPermitNamespace;
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
        (c >= '0' && c <= '9') || c == '-' || c == '_';
      if (!ok) return DefaultPermitNamespace;
    }
    return value;
  }

  public static void Run(
    string root,
    string[] links,
    string[] modules,
    bool privateStage,
    string[] targets,
    bool noWriters,
    string removeStageId,
    bool ordinaryTree,
    bool keepGitFile,
    string finished,
    string expectedVolumeSerial,
    int maxWorkers,
    string hostConcurrencyNamespace,
    int hostWorkerCap,
    int progressIntervalMs,
    long expectedEntries,
    long budgetMs
  ) {
    Scan scan = null;
    try {
      using (var user = WindowsIdentity.GetCurrent()) {
        scan = new Scan(
          links,
          modules,
          privateStage,
          targets,
          user,
          noWriters,
          maxWorkers,
          hostConcurrencyNamespace,
          hostWorkerCap,
          progressIntervalMs,
          expectedEntries,
          budgetMs
        );
        scan.OrdinaryTree = ordinaryTree;
        scan.KeepGitFile = keepGitFile;
        scan.Execute(root, removeStageId, finished, expectedVolumeSerial);
      }
      WriteLine(scan.FormatStatsJson("done"));
    } catch (Exception error) {
      Refusal refusal;
      string entryPath;
      if (scan != null && scan.TryGetRecordedFailure(out refusal, out entryPath)) {
        WriteLine(refusal.ToJson(entryPath));
      } else {
        refusal = error as Refusal ?? new Refusal("native-inspection");
        entryPath = scan == null ? "." : scan.FallbackPath;
        WriteLine(refusal.ToJson(entryPath));
      }
    } finally {
      if (scan != null) scan.Dispose();
    }
  }

  static bool IsNonReparseDirectoryHandle(SafeFileHandle handle) {
    var buf = new byte[8];
    if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, buf, 8)) return false;
    uint attrs = BitConverter.ToUInt32(buf, 0);
    return (attrs & (Directory | Reparse)) == Directory;
  }

  static bool IsNonReparseRegularFile(SafeFileHandle handle) {
    var buf = new byte[8];
    if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, buf, 8)) return false;
    uint attrs = BitConverter.ToUInt32(buf, 0);
    return (attrs & (Directory | Reparse)) == 0;
  }

  static bool TryNtCreateRelative(
    SafeFileHandle parentHandle,
    string name,
    uint access,
    uint share,
    uint disposition,
    uint options,
    out SafeFileHandle handle,
    out int error
  ) {
    handle = null;
    error = 0;
    bool addedRef = false;
    GCHandle pinnedName = default(GCHandle);
    IntPtr usPtr = IntPtr.Zero;
    IntPtr rawHandle = IntPtr.Zero;
    int ntStatus;
    try {
      parentHandle.DangerousAddRef(ref addedRef);
      pinnedName = GCHandle.Alloc(name, GCHandleType.Pinned);
      usPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
      var us = new UnicodeString();
      us.Length = (ushort)(name.Length * 2);
      us.MaximumLength = (ushort)(name.Length * 2);
      us.Buffer = pinnedName.AddrOfPinnedObject();
      Marshal.StructureToPtr(us, usPtr, false);
      var oa = new ObjectAttributes();
      oa.Length = Marshal.SizeOf(typeof(ObjectAttributes));
      oa.RootDirectory = parentHandle.DangerousGetHandle();
      oa.ObjectName = usPtr;
      oa.Attributes = ObjCaseInsensitive;
      oa.SecurityDescriptor = IntPtr.Zero;
      oa.SecurityQualityOfService = IntPtr.Zero;
      IoStatusBlock iosb;
      ntStatus = NtCreateFile(out rawHandle, access | Synchronize, ref oa, out iosb,
        IntPtr.Zero, FileAttributeNormal, share, disposition,
        options | FileOpenForBackupIntent | FileOpenReparsePoint | FileSynchronousIoNonalert,
        IntPtr.Zero, 0);
    } finally {
      if (usPtr != IntPtr.Zero) Marshal.FreeHGlobal(usPtr);
      if (pinnedName.IsAllocated) pinnedName.Free();
      if (addedRef) parentHandle.DangerousRelease();
    }
    if (ntStatus < 0) {
      if (rawHandle != IntPtr.Zero && rawHandle != new IntPtr(-1)) {
        using (var stale = new SafeFileHandle(rawHandle, true)) { }
      }
      uint dos = RtlNtStatusToDosError(ntStatus);
      error = (dos != 0 && dos != 317 && dos <= int.MaxValue) ? (int)dos : ntStatus;
      return false;
    }
    var opened = new SafeFileHandle(rawHandle, true);
    if (opened.IsInvalid) {
      opened.Dispose();
      error = 0;
      return false;
    }
    handle = opened;
    return true;
  }

  // Keeps every validated ancestor directory from LocalApplicationData down to the permit namespace
  // open without FILE_SHARE_DELETE so no ancestor can be replaced with a junction after validation.
  sealed class PermitPool : IDisposable {
    readonly List<SafeFileHandle> AncestorHandles;
    public readonly SafeFileHandle DirHandle;

    PermitPool(List<SafeFileHandle> ancestorHandles, SafeFileHandle dirHandle) {
      AncestorHandles = ancestorHandles;
      DirHandle = dirHandle;
    }

    public static PermitPool OpenAnchored(string ns) {
      var opened = new List<SafeFileHandle>();
      try {
        string baseDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (String.IsNullOrEmpty(baseDir)) return null;
        string fullBase = Path.GetFullPath(baseDir).TrimEnd('\\', '/');
        string rootPath = Path.GetPathRoot(fullBase);
        if (String.IsNullOrEmpty(rootPath) || fullBase.Length < 3 || fullBase[1] != ':') return null;

        SafeFileHandle parent = CreateFileW(@"\\?\" + rootPath, ReadAttributes, ShareReadWrite | ShareDelete,
          IntPtr.Zero, OpenExisting, BackupSemanticsAndOpenReparse, IntPtr.Zero);
        if (parent.IsInvalid) {
          parent.Dispose();
          return null;
        }
        opened.Add(parent);

        string remainder = fullBase.Substring(rootPath.Length);
        string[] baseParts = remainder.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
        if (baseParts.Length == 0) {
          DisposeList(opened);
          return null;
        }
        for (int i = 0; i < baseParts.Length; i++) {
          SafeFileHandle next;
          int err;
          if (!TryNtCreateRelative(parent, baseParts[i], FileListDirectory | ReadAttributes, ShareReadWrite,
              FileOpen, FileDirectoryFile, out next, out err)) {
            if (i == 0 && err == 5) {
              if (!TryNtCreateRelative(parent, baseParts[i], ReadAttributes, ShareReadWrite,
                  FileOpen, FileDirectoryFile, out next, out err)) {
                DisposeList(opened);
                return null;
              }
            } else {
              DisposeList(opened);
              return null;
            }
          }
          if (!IsNonReparseDirectoryHandle(next)) {
            next.Dispose();
            DisposeList(opened);
            return null;
          }
          opened.Add(next);
          parent = next;
        }

        string[] subdirs = new string[] { "CodeShip", "worktree-walk-permits", ns };
        for (int i = 0; i < subdirs.Length; i++) {
          SafeFileHandle next;
          int err;
          if (!TryNtCreateRelative(parent, subdirs[i], FileListDirectory | ReadAttributes, ShareReadWrite,
              FileOpenIf, FileDirectoryFile, out next, out err)) {
            DisposeList(opened);
            return null;
          }
          if (!IsNonReparseDirectoryHandle(next)) {
            next.Dispose();
            DisposeList(opened);
            return null;
          }
          opened.Add(next);
          parent = next;
        }

        return new PermitPool(opened, parent);
      } catch {
        DisposeList(opened);
        return null;
      }
    }

    static void DisposeList(List<SafeFileHandle> handles) {
      for (int i = handles.Count - 1; i >= 0; i--) {
        try { handles[i].Dispose(); } catch { }
      }
      handles.Clear();
    }

    public void Dispose() {
      DisposeList(AncestorHandles);
    }
  }

  // Enforces a hard cross-session worker cap via handle-anchored exclusive OS file locks (FILE_SHARE_NONE).
  // The Windows kernel releases open file handles automatically on TerminateProcess.
  sealed class WorkerPermit : IDisposable {
    readonly SafeFileHandle PermitDirHandle;
    readonly string[] SlotNames;
    readonly int Cap;
    readonly int StartOffset;
    SafeFileHandle HeldHandle;
    public bool Failed;
    public int AcquireError;

    public WorkerPermit(SafeFileHandle permitDirHandle, int cap, int startOffset) {
      PermitDirHandle = permitDirHandle;
      Cap = cap;
      StartOffset = startOffset < 0 ? 0 : startOffset;
      if (permitDirHandle == null || permitDirHandle.IsInvalid) {
        Failed = true;
        return;
      }
      SlotNames = new string[cap];
      for (int i = 0; i < cap; i++) {
        SlotNames[i] = "slot-" + i.ToString(CultureInfo.InvariantCulture) + ".lock";
      }
    }

    public bool IsHeld { get { return HeldHandle != null; } }

    public void RequireAvailable() {
      if (Failed) Require(false, "concurrency-permit", AcquireError);
    }

    public bool TryAcquireNonBlocking() {
      if (HeldHandle != null) return true;
      if (Failed || SlotNames == null || PermitDirHandle == null || PermitDirHandle.IsInvalid) {
        Failed = true;
        return false;
      }
      for (int k = 0; k < Cap; k++) {
        int idx = (StartOffset + k) % Cap;
        SafeFileHandle handle;
        int err;
        if (TryNtCreateRelative(PermitDirHandle, SlotNames[idx], GenericWrite | ReadAttributes, ShareNone,
            FileOpenIf, FileNonDirectoryFile, out handle, out err)) {
          if (IsNonReparseRegularFile(handle)) {
            HeldHandle = handle;
            return true;
          }
          handle.Dispose();
          Failed = true;
          AcquireError = 0;
          return false;
        }
        if (err == 32) continue; // ERROR_SHARING_VIOLATION: held by another worker/session.
        Failed = true;
        AcquireError = err;
        return false;
      }
      return false;
    }

    public void Release() {
      if (HeldHandle == null) return;
      var handle = HeldHandle;
      HeldHandle = null;
      try { handle.Dispose(); } catch { }
    }

    public void Dispose() {
      Release();
    }
  }

  struct ChildEntry {
    public readonly string Name;
    public readonly string Relative;
    public readonly bool ExpectDir;

    public ChildEntry(string name, string relative, bool expectDir) {
      Name = name;
      Relative = relative;
      ExpectDir = expectDir;
    }
  }

  sealed class DirState {
    public readonly SafeFileHandle Handle;
    public readonly DirState Parent;
    public readonly string Relative;
    public readonly bool InsideModules;
    public readonly bool Selected;
    public readonly int Depth;
    public readonly byte[] SecurityBytes;
    public readonly HashSet<SecurityIdentifier> InheritedWriteSids;
    public readonly bool IsRemoval;
    public readonly bool IsRootParent;

    public HashSet<string> SeenNames;
    public List<ChildEntry> Batch;
    public int NextIndex;
    public bool EnumDone;
    public bool EnumInFlight;
    public int PendingChildren;
    public bool CompletionClaimed;
    int DisposedFlag;

    public DirState(
      SafeFileHandle handle,
      DirState parent,
      string relative,
      bool insideModules,
      bool selected,
      int depth,
      byte[] securityBytes,
      HashSet<SecurityIdentifier> inheritedWriteSids,
      bool isRemoval,
      bool isRootParent
    ) {
      Handle = handle;
      Parent = parent;
      Relative = relative;
      InsideModules = insideModules;
      Selected = selected;
      Depth = depth;
      SecurityBytes = securityBytes;
      InheritedWriteSids = inheritedWriteSids;
      IsRemoval = isRemoval;
      IsRootParent = isRootParent;
      if (!isRootParent) SeenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    }

    public void DisposeHandle() {
      if (Interlocked.Exchange(ref DisposedFlag, 1) == 0) {
        Handle.Dispose();
      }
    }
  }

  sealed class WorkerState : IDisposable {
    public byte[] Buffer = new byte[65536];
    public byte[] EnumBuffer = new byte[65536];
    public IntPtr UnicodeStringPtr;
    public string CurrentPath = ".";

    public WorkerState() {
      UnicodeStringPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
    }

    public void Dispose() {
      if (UnicodeStringPtr != IntPtr.Zero) {
        Marshal.FreeHGlobal(UnicodeStringPtr);
        UnicodeStringPtr = IntPtr.Zero;
      }
    }
  }

  struct WorkTask {
    public bool IsEnum;
    public bool IsPrune;
    public bool IsDeferredRemoval;
    public DirState Dir;
    public ChildEntry Child;
  }

  struct DeferredRemoval {
    public readonly DirState ParentDir;
    public readonly ChildEntry Child;

    public DeferredRemoval(DirState parentDir, ChildEntry child) {
      ParentDir = parentDir;
      Child = child;
    }
  }

  sealed class Scan : IDisposable {
    readonly HashSet<string> Links, Modules;
    readonly HashSet<string> Targets, Ancestors;
    readonly bool PrivateStage, NoWriters;
    readonly SecurityIdentifier Owner, SystemSid, AdminsSid;
    readonly IntPtr Token;
    readonly int MaxWorkers;
    readonly int HostCap;
    readonly PermitPool Pool;
    readonly int ProcessId;
    readonly int ProgressIntervalMs;
    readonly long ExpectedEntries;
    readonly long BudgetMs;
    readonly Stopwatch WalkClock = new Stopwatch();
    readonly object Sync = new object();
    readonly object FailureLock = new object();
    readonly object DoneSync = new object();
    readonly LinkedList<DirState>[] WorkerDeques;
    readonly Queue<DeferredRemoval> DeferredRemovals = new Queue<DeferredRemoval>();
    readonly HashSet<DirState> OpenDirs = new HashSet<DirState>();

    SafeFileHandle OwnWalkerSlot;
    int OwnWalkerSlotIndex = -1;
    bool PresenceOverflow;
    bool DrainingDeferred;
    bool DeferredInFlight;
    long LastLatencyAdjustMs;
    ulong StageId;
    public bool OrdinaryTree;
    public bool KeepGitFile;
    long Finished;
    uint ExpectedVolumeSerial;
    bool HasExpectedVolumeSerial;
    uint ParentVolumeSerial;

    int Count;
    long EntriesDone;
    int InFlightOpens;
    int PeakInFlightOpens;
    int OpenDirCount;
    int PeakOpenDirCount;
    int BusyWorkers;
    int RunningWorkers;
    int ReadyWorkers;
    int EffectiveWorkers;
    int LatencyCap;
    int ActiveWalkers = 1;
    long TotalOpens;
    long TotalOpenTicks;
    long WindowOpens;
    long WindowOpenTicks;
    volatile bool StopRequested;
    volatile string FailureCutoff;
    Refusal FirstFailure;
    string FirstFailurePath;
    public string FallbackPath = ".";

    public Scan(
      string[] links,
      string[] modules,
      bool privateStage,
      string[] targets,
      WindowsIdentity user,
      bool noWriters,
      int maxWorkers,
      string hostConcurrencyNamespace,
      int hostWorkerCap,
      int progressIntervalMs,
      long expectedEntries,
      long budgetMs
    ) {
      NoWriters = noWriters;
      Links = new HashSet<string>(links ?? new string[0], StringComparer.Ordinal);
      Modules = new HashSet<string>(modules ?? new string[0], StringComparer.Ordinal);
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
      SystemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
      AdminsSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
      int requestedHostCap = hostWorkerCap <= 0 ? DefaultHostWorkerCap : hostWorkerCap;
      if (requestedHostCap < 1) requestedHostCap = 1;
      if (requestedHostCap > MaxAllowedWorkers) requestedHostCap = MaxAllowedWorkers;
      HostCap = requestedHostCap;
      int requestedWorkers = maxWorkers <= 0 ? DefaultWorkers : maxWorkers;
      if (requestedWorkers < 1) requestedWorkers = 1;
      if (requestedWorkers > HostCap) requestedWorkers = HostCap;
      MaxWorkers = requestedWorkers;
      WorkerDeques = new LinkedList<DirState>[MaxWorkers];
      for (int i = 0; i < MaxWorkers; i++) WorkerDeques[i] = new LinkedList<DirState>();
      Pool = PermitPool.OpenAnchored(SanitizeNamespace(hostConcurrencyNamespace));
      try {
        using (var proc = Process.GetCurrentProcess()) { ProcessId = proc.Id; }
      } catch {
        ProcessId = 0;
      }
      LatencyCap = MaxWorkers;
      ProgressIntervalMs = progressIntervalMs <= 0 ? ${SETUP_HEARTBEAT_MS} : progressIntervalMs;
      ExpectedEntries = expectedEntries > 0 ? expectedEntries : 0;
      BudgetMs = budgetMs > 0 ? budgetMs : 0;
      AcquireWalkerPresence();
      ActiveWalkers = CountActiveWalkers();
      EffectiveWorkers = ComputeEffectiveWorkers(ActiveWalkers, LatencyCap);
    }

    public void Dispose() {
      DisposeAllOpenDirs();
      if (OwnWalkerSlot != null) {
        try { OwnWalkerSlot.Dispose(); } catch { }
        OwnWalkerSlot = null;
        OwnWalkerSlotIndex = -1;
      }
      if (Pool != null) {
        Pool.Dispose();
      }
    }

    static string WalkerSlotName(int index) {
      return "walker-" + index.ToString(CultureInfo.InvariantCulture) + ".lock";
    }

    void AcquireWalkerPresence() {
      if (Pool == null) {
        PresenceOverflow = true;
        return;
      }
      for (int i = 0; i < HostWalkerPresenceSlots; i++) {
        // Hold GENERIC_WRITE with FILE_SHARE_READ: peer claimers (GENERIC_WRITE) and presence
        // observers (GENERIC_READ + FILE_SHARE_READ) both see ERROR_SHARING_VIOLATION while live.
        SafeFileHandle handle;
        int err;
        if (TryNtCreateRelative(Pool.DirHandle, WalkerSlotName(i), GenericWrite | ReadAttributes, ShareRead,
            FileOpenIf, FileNonDirectoryFile, out handle, out err)) {
          if (IsNonReparseRegularFile(handle)) {
            OwnWalkerSlot = handle;
            OwnWalkerSlotIndex = i;
            return;
          }
          handle.Dispose();
          PresenceOverflow = true;
          return;
        }
        if (err == 32) continue;
        PresenceOverflow = true;
        return;
      }
      PresenceOverflow = true;
    }

    int CountActiveWalkers() {
      if (PresenceOverflow || Pool == null) return HostWalkerPresenceSlots + 1;
      int active = 0;
      for (int i = 0; i < HostWalkerPresenceSlots; i++) {
        if (i == OwnWalkerSlotIndex) {
          active++;
          continue;
        }
        SafeFileHandle handle;
        int err;
        if (TryNtCreateRelative(Pool.DirHandle, WalkerSlotName(i), GenericRead, ShareRead,
            FileOpen, FileNonDirectoryFile, out handle, out err)) {
          handle.Dispose();
          continue;
        }
        if (err == 32) {
          active++;
        } else if (err != 2 && err != 3) {
          return HostWalkerPresenceSlots + 1;
        }
      }
      return active > 0 ? active : 1;
    }

    int ComputeEffectiveWorkers(int walkers, int latencyCap) {
      int hostShare = HostCap / (walkers > 0 ? walkers : 1);
      if (hostShare < 1) hostShare = 1;
      int cap = Math.Min(MaxWorkers, Math.Min(hostShare, latencyCap));
      return cap < 1 ? 1 : cap;
    }

    public bool TryGetRecordedFailure(out Refusal refusal, out string entryPath) {
      lock (FailureLock) {
        refusal = FirstFailure;
        entryPath = FirstFailurePath;
        return refusal != null;
      }
    }

    void RecordFailure(Exception error, string path) {
      bool isTypedRefusal = error is Refusal;
      var refusal = error as Refusal ?? new Refusal("native-inspection");
      string normalized = path ?? ".";
      bool hardStop = StageId != 0 || !isTypedRefusal || refusal.HardStop ||
        refusal.Check == "concurrency-permit" ||
        refusal.Check.StartsWith("concurrency-permit/", StringComparison.Ordinal) ||
        normalized.Length == 0 || normalized == "." || normalized == "..";
      string nextCutoff = null;
      lock (FailureLock) {
        if (FirstFailure == null) {
          FirstFailure = refusal;
          FirstFailurePath = normalized;
        } else {
          bool firstIsTyped = FirstFailure.Check != "native-inspection";
          if (isTypedRefusal && !firstIsTyped) {
            FirstFailure = refusal;
            FirstFailurePath = normalized;
          } else if (isTypedRefusal == firstIsTyped) {
            int pathCmp = StringComparer.Ordinal.Compare(normalized, FirstFailurePath);
            if (pathCmp < 0 || (pathCmp == 0 && StringComparer.Ordinal.Compare(refusal.Check, FirstFailure.Check) < 0)) {
              FirstFailure = refusal;
              FirstFailurePath = normalized;
            }
          }
        }
        if (!hardStop && FirstFailure != null && FirstFailure.Check != "native-inspection") {
          nextCutoff = FirstFailurePath;
        }
      }
      if (hardStop) {
        StopRequested = true;
      } else if (nextCutoff != null) {
        FailureCutoff = nextCutoff;
      }
      lock (Sync) {
        Monitor.PulseAll(Sync);
      }
    }

    bool IsPastInspectCutoff(string relative) {
      if (StageId != 0) return false;
      string cutoff = FailureCutoff;
      return cutoff != null && relative.Length > 0 &&
        StringComparer.Ordinal.Compare(relative, cutoff) >= 0;
    }

    void RecordOpenTiming(long ticks) {
      Interlocked.Increment(ref TotalOpens);
      Interlocked.Add(ref TotalOpenTicks, ticks);
      Interlocked.Increment(ref WindowOpens);
      Interlocked.Add(ref WindowOpenTicks, ticks);
    }

    void AdjustConcurrency(long nowMs) {
      int walkers = CountActiveWalkers();
      int nextLatencyCap = LatencyCap;
      // Retain latency samples across 250 ms fair-share ticks until enough completions accumulate
      // so sustained slow I/O (< 32 opens per 250 ms) still drives backoff instead of being discarded.
      long pendingSamples = Interlocked.Read(ref WindowOpens);
      long latencyElapsedMs = nowMs - LastLatencyAdjustMs;
      if (ShouldSampleLatencyWindow(pendingSamples, latencyElapsedMs)) {
        long windowCount = Interlocked.Exchange(ref WindowOpens, 0);
        long windowTicks = Interlocked.Exchange(ref WindowOpenTicks, 0);
        LastLatencyAdjustMs = nowMs;
        if (windowCount > 0) {
          double avgMs = (windowTicks * 1000.0) / (Stopwatch.Frequency * (double)windowCount);
          nextLatencyCap = AdjustLatencyCap(nextLatencyCap, MaxWorkers, avgMs);
        }
      }
      LatencyCap = nextLatencyCap;
      ActiveWalkers = walkers;
      int nextEffective = ComputeEffectiveWorkers(walkers, nextLatencyCap);
      lock (Sync) {
        bool changed = nextEffective != EffectiveWorkers;
        EffectiveWorkers = nextEffective;
        if (changed) Monitor.PulseAll(Sync);
      }
    }

    public string FormatStatsJson(string kind) {
      long elapsedMs = Math.Max(1L, WalkClock.ElapsedMilliseconds);
      long entries = Interlocked.Read(ref EntriesDone);
      long rate = (long)Math.Round((entries * 1000.0) / elapsedMs);
      long opens = Interlocked.Read(ref TotalOpens);
      long openTicks = Interlocked.Read(ref TotalOpenTicks);
      double avgOpenMs = opens > 0
        ? Math.Round((openTicks * 1000.0) / (Stopwatch.Frequency * (double)opens), 2)
        : 0.0;
      int openDirs = Volatile.Read(ref OpenDirCount);
      int peakOpenDirs = Volatile.Read(ref PeakOpenDirCount);
      int peakInFlight = Volatile.Read(ref PeakInFlightOpens);
      int workers;
      int queueDepth = 0;
      lock (Sync) {
        workers = EffectiveWorkers;
        for (int i = 0; i < WorkerDeques.Length; i++) queueDepth += WorkerDeques[i].Count;
        queueDepth += DeferredRemovals.Count;
      }
      long cpuMs = -1;
      try {
        using (var proc = Process.GetCurrentProcess()) {
          cpuMs = (long)Math.Round(proc.TotalProcessorTime.TotalMilliseconds);
        }
      } catch {
        cpuMs = -1;
      }
      var sb = new StringBuilder(256);
      sb.Append("{\"type\":");
      AppendJsonString(sb, kind);
      sb.Append(",\"entries\":");
      sb.Append(entries.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"rate\":");
      sb.Append(rate.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"elapsedMs\":");
      sb.Append(elapsedMs.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"workers\":");
      sb.Append(workers.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"maxWorkers\":");
      sb.Append(MaxWorkers.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"activeWalkers\":");
      sb.Append(ActiveWalkers.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"peakInFlight\":");
      sb.Append(peakInFlight.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"openDirs\":");
      sb.Append(openDirs.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"peakOpenDirs\":");
      sb.Append(peakOpenDirs.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"queueDepth\":");
      sb.Append(queueDepth.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\"avgOpenMs\":");
      sb.Append(avgOpenMs.ToString("0.##", CultureInfo.InvariantCulture));
      sb.Append(",\"cpuMs\":");
      sb.Append(cpuMs.ToString(CultureInfo.InvariantCulture));
      if (kind == "progress" && ExpectedEntries > 0 && entries > 0 && elapsedMs >= 1000) {
        long projectedTotalMs = (long)Math.Round((ExpectedEntries * (double)elapsedMs) / entries);
        sb.Append(",\"projectedTotalMs\":");
        sb.Append(projectedTotalMs.ToString(CultureInfo.InvariantCulture));
        if (BudgetMs > 0 && projectedTotalMs > BudgetMs) {
          sb.Append(",\"projectedOverrunMs\":");
          sb.Append((projectedTotalMs - BudgetMs).ToString(CultureInfo.InvariantCulture));
        }
      }
      sb.Append('}');
      return sb.ToString();
    }

    static bool TryReadNtfsVolume(SafeFileHandle handle, out uint volumeSerial) {
      volumeSerial = 0;
      uint maxComp, fsFlags;
      var fsName = new StringBuilder(64);
      if (!GetVolumeInformationByHandleW(handle, IntPtr.Zero, 0, out volumeSerial, out maxComp, out fsFlags, fsName, fsName.Capacity))
        return false;
      return String.Equals(fsName.ToString(), "NTFS", StringComparison.OrdinalIgnoreCase);
    }

    // Setup receipts require NTFS. Ordinary removals need the same volume and 64-bit
    // file index as lstat, including on shares that do not expose FILE_ID_INFO.
    bool ReadVolume(SafeFileHandle handle, bool root, out uint volume) {
      if (!OrdinaryTree) return TryReadNtfsVolume(handle, out volume);
      FileInformation info;
      bool ok = GetFileInformationByHandle(handle, out info);
      volume = info.Volume;
      return ok && (!root || (((ulong)info.IndexHigh << 32) | info.IndexLow) == StageId);
    }

    SafeFileHandle OpenAbsolute(string path, uint access, uint share) {
      var handle = CreateFileW(path, access, share, IntPtr.Zero, OpenExisting,
        BackupSemanticsAndOpenReparse, IntPtr.Zero);
      if (handle.IsInvalid) {
        int error = Marshal.GetLastWin32Error();
        handle.Dispose();
        Require(false, "open-entry", error);
      }
      return handle;
    }

    SafeFileHandle OpenRelative(WorkerState worker, SafeFileHandle parentHandle, string name,
      uint access, uint share, uint options) {
      Require(name != null && name.Length > 0 && name.Length <= 32767 &&
        name != "." && name != ".." &&
        name.IndexOf('\\') < 0 && name.IndexOf('/') < 0 &&
        name.IndexOf(':') < 0 && name.IndexOf('\0') < 0,
        "ambiguous-entry-name");
      bool addedRef = false;
      GCHandle pinnedName = default(GCHandle);
      long started = Stopwatch.GetTimestamp();
      int inFlight = Interlocked.Increment(ref InFlightOpens);
      UpdateMax(ref PeakInFlightOpens, inFlight);
      IntPtr rawHandle = IntPtr.Zero;
      int ntStatus;
      try {
        parentHandle.DangerousAddRef(ref addedRef);
        pinnedName = GCHandle.Alloc(name, GCHandleType.Pinned);
        var us = new UnicodeString();
        us.Length = (ushort)(name.Length * 2);
        us.MaximumLength = (ushort)(name.Length * 2);
        us.Buffer = pinnedName.AddrOfPinnedObject();
        Marshal.StructureToPtr(us, worker.UnicodeStringPtr, false);
        var oa = new ObjectAttributes();
        oa.Length = Marshal.SizeOf(typeof(ObjectAttributes));
        oa.RootDirectory = parentHandle.DangerousGetHandle();
        oa.ObjectName = worker.UnicodeStringPtr;
        oa.Attributes = ObjCaseInsensitive;
        oa.SecurityDescriptor = IntPtr.Zero;
        oa.SecurityQualityOfService = IntPtr.Zero;
        IoStatusBlock iosb;
        ntStatus = NtOpenFile(out rawHandle, access | Synchronize, ref oa, out iosb, share,
          options | FileOpenForBackupIntent | FileOpenReparsePoint | FileSynchronousIoNonalert);
      } finally {
        long elapsed = Stopwatch.GetTimestamp() - started;
        Interlocked.Decrement(ref InFlightOpens);
        RecordOpenTiming(elapsed);
        if (pinnedName.IsAllocated) pinnedName.Free();
        if (addedRef) parentHandle.DangerousRelease();
      }
      if (ntStatus < 0) {
        if (rawHandle != IntPtr.Zero && rawHandle != new IntPtr(-1)) {
          using (var stale = new SafeFileHandle(rawHandle, true)) { }
        }
        uint dos = RtlNtStatusToDosError(ntStatus);
        int code = (dos != 0 && dos != 317 && dos <= int.MaxValue) ? (int)dos : ntStatus;
        Require(false, "open-entry", code);
      }
      var handle = new SafeFileHandle(rawHandle, true);
      if (handle.IsInvalid) {
        handle.Dispose();
        Require(false, "open-entry");
      }
      return handle;
    }

    uint ReadAttributesAndTag(WorkerState worker, SafeFileHandle handle, out uint tag) {
      // FAT can report attributes but rejects FileAttributeTagInfo. A reparse
      // point still needs a known tag before we may treat it as a leaf.
      if (OrdinaryTree) {
        FileInformation info;
        Require(GetFileInformationByHandle(handle, out info), "read-attributes", Marshal.GetLastWin32Error());
        if ((info.Attributes & Reparse) == 0) {
          tag = 0;
          return info.Attributes;
        }
      }
      Require(GetFileInformationByHandleEx(handle, FileAttributeTagInfo, worker.Buffer, 8),
        "read-attributes", Marshal.GetLastWin32Error());
      tag = BitConverter.ToUInt32(worker.Buffer, 4);
      return BitConverter.ToUInt32(worker.Buffer, 0);
    }

    RawSecurityDescriptor ReadSecurity(WorkerState worker, SafeFileHandle handle) {
      int needed;
      if (!GetKernelObjectSecurity(handle, OwnerAndDacl, worker.Buffer, worker.Buffer.Length, out needed)) {
        int error = Marshal.GetLastWin32Error();
        if (error == 122 && needed > worker.Buffer.Length && needed <= MaxSecurityBufferBytes) {
          worker.Buffer = new byte[needed];
          Require(GetKernelObjectSecurity(handle, OwnerAndDacl, worker.Buffer, worker.Buffer.Length, out needed),
            "read-security", Marshal.GetLastWin32Error());
        } else {
          Require(false, "read-security", error);
        }
      }
      return new RawSecurityDescriptor(worker.Buffer, 0);
    }

    static byte[] SerializeSecurity(RawSecurityDescriptor sd) {
      if (sd == null) return null;
      var bytes = new byte[sd.BinaryLength];
      sd.GetBinaryForm(bytes, 0);
      return bytes;
    }

    static HashSet<SecurityIdentifier> CollectInheritedWriteSids(RawSecurityDescriptor sd) {
      var sids = new HashSet<SecurityIdentifier>();
      if (sd == null || sd.DiscretionaryAcl == null) return sids;
      foreach (GenericAce ace in sd.DiscretionaryAcl) {
        var common = ace as CommonAce;
        if (common != null && common.AceType == AceType.AccessAllowed &&
            (((uint)common.AccessMask) & ~ReadOnlyAccessMask) != 0) {
          sids.Add(common.SecurityIdentifier);
        }
      }
      return sids;
    }

    void CheckSecurity(WorkerState worker, RawSecurityDescriptor entry, DirState parentDir, bool directory) {
      var acl = entry.DiscretionaryAcl;
      Require(Owner.Equals(entry.Owner), "entry-owner");
      Require(acl != null && (entry.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0,
        "acl-inheritance");
      bool allInherited = true;
      foreach (GenericAce ace in acl) allInherited &= (ace.AceFlags & AceFlags.Inherited) != 0;
      if (allInherited) {
        foreach (GenericAce ace in acl) {
          var common = ace as CommonAce;
          Require(common != null, "explicit-ace");
          if (common.AceType == AceType.AccessAllowed &&
              (((uint)common.AccessMask) & ~ReadOnlyAccessMask) != 0) {
            var sid = common.SecurityIdentifier;
            Require(Owner.Equals(sid) || SystemSid.Equals(sid) || AdminsSid.Equals(sid) ||
              (parentDir != null && parentDir.InheritedWriteSids != null && parentDir.InheritedWriteSids.Contains(sid)),
              "explicit-ace");
          }
        }
        return;
      }
      Require((entry.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) == 0,
        "explicit-ace");

      // Older NTFS DACLs can contain inherited entries without INHERITED_ACE.
      // Accept that representation only when it matches Windows' inheritance calculation.
      Require(parentDir != null && parentDir.SecurityBytes != null, "derive-acl");
      var mapping = new GenericMapping { Read = 0x120089, Write = 0x120116,
        Execute = 0x1200a0, All = 0x1f01ff };
      IntPtr expected = IntPtr.Zero;
      Require(CreatePrivateObjectSecurityEx(parentDir.SecurityBytes, IntPtr.Zero, out expected, IntPtr.Zero,
        directory, DaclAutoInherit, Token, ref mapping),
        "derive-acl", Marshal.GetLastWin32Error());
      try {
        int length = GetSecurityDescriptorLength(expected);
        Require(length > 0 && length <= MaxSecurityBufferBytes, "derived-acl-size");
        if (length > worker.Buffer.Length) worker.Buffer = new byte[length];
        Marshal.Copy(expected, worker.Buffer, 0, length);
        var inherited = new RawSecurityDescriptor(worker.Buffer, 0).DiscretionaryAcl;
        Require(inherited != null && inherited.Revision == acl.Revision && inherited.Count == acl.Count,
          "explicit-ace");
        for (int i = 0; i < acl.Count; i++) {
          inherited[i].AceFlags &= ~AceFlags.Inherited;
          Require(acl[i].Equals(inherited[i]), "explicit-ace");
        }
      } finally { DestroyPrivateObjectSecurity(ref expected); }
    }

    void RegisterOpenDir(DirState dir) {
      lock (Sync) {
        OpenDirs.Add(dir);
      }
      int current = Interlocked.Increment(ref OpenDirCount);
      UpdateMax(ref PeakOpenDirCount, current);
    }

    void UnregisterAndDisposeDir(DirState dir) {
      dir.DisposeHandle();
      bool removed;
      lock (Sync) {
        removed = OpenDirs.Remove(dir);
      }
      if (removed) Interlocked.Decrement(ref OpenDirCount);
    }

    void DisposeAllOpenDirs() {
      List<DirState> remaining;
      lock (Sync) {
        remaining = new List<DirState>(OpenDirs);
        OpenDirs.Clear();
      }
      remaining.Sort(delegate(DirState a, DirState b) { return b.Depth.CompareTo(a.Depth); });
      for (int i = 0; i < remaining.Count; i++) {
        remaining[i].DisposeHandle();
      }
      Volatile.Write(ref OpenDirCount, 0);
    }

    static int CompareChildEntries(ChildEntry a, ChildEntry b) {
      return StringComparer.Ordinal.Compare(a.Relative, b.Relative);
    }

    bool EnumerateNextBatch(WorkerState worker, DirState dir, out List<ChildEntry> batch) {
      batch = null;
      worker.CurrentPath = dir.Relative;
      while (!StopRequested && !IsPastInspectCutoff(dir.Relative)) {
        byte[] buf = worker.EnumBuffer;
        if (!GetFileInformationByHandleEx(dir.Handle, FileFullDirectoryInfo, buf, buf.Length)) {
          int err = Marshal.GetLastWin32Error();
          if (err == 18) return false; // ERROR_NO_MORE_FILES
          if (err == 122 && buf.Length < MaxSecurityBufferBytes) {
            buf = new byte[Math.Min(buf.Length * 2, MaxSecurityBufferBytes)];
            worker.EnumBuffer = buf;
            continue;
          }
          worker.CurrentPath = dir.Relative;
          Require(false, "enumerate-directory", err);
        }
        var leaves = new List<ChildEntry>();
        var dirs = new List<ChildEntry>();
        int offset = 0;
        while (true) {
          Require(offset >= 0 && offset + 68 <= buf.Length, "enumerate-directory");
          int next = BitConverter.ToInt32(buf, offset);
          uint attrs = BitConverter.ToUInt32(buf, offset + 56);
          int nameBytes = BitConverter.ToInt32(buf, offset + 60);
          Require(nameBytes > 0 && (nameBytes & 1) == 0 && offset + 68 + nameBytes <= buf.Length,
            "enumerate-directory");
          string name = Encoding.Unicode.GetString(buf, offset + 68, nameBytes);
          if (name != "." && name != ".." &&
            !(KeepGitFile && dir.Relative.Length == 0 && String.Equals(name, ".git", StringComparison.OrdinalIgnoreCase))) {
            string child = dir.Relative.Length == 0 ? name : dir.Relative + "/" + name;
            if (dir.IsRemoval || dir.Selected || Targets.Contains(child) || Ancestors.Contains(child)) {
              bool validName = dir.SeenNames.Add(name) && !name.EndsWith(".") && !name.EndsWith(" ") &&
                !name.Contains("\ufffd") && name.IndexOf('\\') < 0 && name.IndexOf('/') < 0 &&
                name.IndexOf(':') < 0 && name.IndexOf('\0') < 0;
              if (!validName) {
                if (StageId != 0) {
                  worker.CurrentPath = child;
                  Require(false, "ambiguous-entry-name");
                }
                // Record the typed enumeration refusal without discarding earlier entries in the
                // same batch or directory so the lexicographically earliest refusal still wins.
                RecordFailure(new Refusal("ambiguous-entry-name"), child);
              } else if (!IsPastInspectCutoff(child)) {
                bool expectDir = (attrs & (Directory | Reparse)) == Directory;
                if (expectDir) dirs.Add(new ChildEntry(name, child, true));
                else leaves.Add(new ChildEntry(name, child, false));
              }
            }
          }
          if (next == 0) break;
          Require(next > 0 && offset + next <= buf.Length, "enumerate-directory");
          offset += next;
        }
        if (leaves.Count > 0 || dirs.Count > 0) {
          // Process leaves before subdirectories in Ordinal order so LIFO bounds open directory
          // handles while converging quickly toward the lexicographically earliest failure.
          if (leaves.Count > 1) leaves.Sort(CompareChildEntries);
          if (dirs.Count > 1) dirs.Sort(CompareChildEntries);
          if (dirs.Count > 0) leaves.AddRange(dirs);
          batch = leaves;
          return true;
        }
      }
      return false;
    }

    static void SetAttributes(SafeFileHandle handle, uint attributes) {
      var info = new BasicInformation { Attributes = attributes == 0 ? FileAttributeNormal : attributes };
      Require(SetFileInformationByHandle(handle, FileBasicInfo, ref info, Marshal.SizeOf(info)),
        "remove-entry", Marshal.GetLastWin32Error());
    }

    void DeleteHandle(WorkerState worker, SafeFileHandle handle, string relative) {
      worker.CurrentPath = relative;
      uint flags = DispositionDelete | PosixSemantics | IgnoreReadOnly;
      if (SetFileInformationByHandle(handle, FileDispositionInfoEx, ref flags, 4)) return;
      int error = Marshal.GetLastWin32Error();
      Require(OrdinaryTree && (error == 1 || error == 50 || error == 87 || error == 120),
        "remove-entry", error);
      flags = DispositionDelete;
      FileInformation info;
      Require(GetFileInformationByHandle(handle, out info), "read-attributes", Marshal.GetLastWin32Error());
      if ((info.Attributes & FileAttributeReadOnly) == 0) {
        Require(SetFileInformationByHandle(handle, FileDispositionInfo, ref flags, 4),
          "remove-entry", Marshal.GetLastWin32Error());
        return;
      }
      // Plain delete lacks IgnoreReadOnly. Only change an unshared entry, and
      // obtain attribute access to the pinned file without resolving its path again.
      Require(info.Links == 1, "remove-entry", 5);
      using (var writable = ReOpenFile(handle, WriteAttributes, ShareReadWrite | ShareDelete,
        BackupSemanticsAndOpenReparse)) {
        Require(!writable.IsInvalid, "remove-entry", Marshal.GetLastWin32Error());
        SetAttributes(writable, info.Attributes & ~FileAttributeReadOnly);
        if (SetFileInformationByHandle(handle, FileDispositionInfo, ref flags, 4)) return;
        error = Marshal.GetLastWin32Error();
        SetAttributes(writable, info.Attributes);
      }
      Require(false, "remove-entry", error);
    }

    void CascadeCompletion(WorkerState worker, DirState start, bool decrementStart, bool markEnumDone) {
      DirState toFinish = null;
      lock (Sync) {
        if (decrementStart) start.PendingChildren--;
        if (markEnumDone) {
          start.EnumDone = true;
          start.EnumInFlight = false;
          start.SeenNames = null;
        }
        if (!StopRequested && start.EnumDone && !start.EnumInFlight &&
            start.PendingChildren == 0 && !start.CompletionClaimed) {
          start.CompletionClaimed = true;
          toFinish = start;
        }
      }
      while (toFinish != null) {
        DirState cur = toFinish;
        toFinish = null;
        try {
          if (cur.IsRemoval && !cur.IsRootParent && !StopRequested && !(KeepGitFile && cur.Relative.Length == 0)) {
            DeleteHandle(worker, cur.Handle, cur.Relative);
            Interlocked.Increment(ref EntriesDone);
          }
        } finally {
          // Close the directory handle before decrementing parent's PendingChildren so NTFS
          // finishes unlinking this directory before its parent can be deleted.
          UnregisterAndDisposeDir(cur);
        }
        if (cur.Parent != null) {
          lock (Sync) {
            cur.Parent.PendingChildren--;
            if (!StopRequested && cur.Parent.EnumDone && !cur.Parent.EnumInFlight &&
                cur.Parent.PendingChildren == 0 && !cur.Parent.CompletionClaimed) {
              cur.Parent.CompletionClaimed = true;
              toFinish = cur.Parent;
            }
          }
        }
      }
    }

    void InspectEntry(
      WorkerState worker,
      int workerIndex,
      DirState parentDir,
      string name,
      string relative,
      bool expectDir,
      bool isRoot,
      bool insideModules,
      bool selected,
      int depth,
      bool isDeferredRetry,
      out bool transferredToChildDir,
      out bool deferredRemoval
    ) {
      transferredToChildDir = false;
      deferredRemoval = false;
      if (IsPastInspectCutoff(relative)) return;
      worker.CurrentPath = relative;
      if (!isDeferredRetry) {
        // Depth exhaustion is path-local so inspect mode still selects the lexicographically
        // earliest refusal; global entry exhaustion stops the walk immediately.
        Require(depth < MaxDepth, "inspection-limit");
        Require(Interlocked.Increment(ref Count) <= MaxEntries, "inspection-limit", 0, 0, true);
      }
      if (StageId != 0) {
        RemoveEntry(worker, workerIndex, parentDir, name, relative, expectDir, isRoot, depth, isDeferredRetry,
          out transferredToChildDir, out deferredRemoval);
        return;
      }
      bool noWritersTarget = NoWriters && Targets != null && Targets.Contains(relative);
      bool openAsDir = isRoot || expectDir;
      uint access = ReadControl | ReadAttributes | ReadEa;
      if (openAsDir || noWritersTarget) access |= FileListDirectory;
      uint share = noWritersTarget ? ShareRead : ShareReadWrite;
      uint openOptions = (!isRoot && expectDir) ? FileDirectoryFile : 0u;
      SafeFileHandle handle = OpenRelative(worker, parentDir.Handle, name, access, share, openOptions);
      try {
        uint tag;
        uint attrs = ReadAttributesAndTag(worker, handle, out tag);
        bool directory = (attrs & Directory) != 0;
        bool reparse = (attrs & Reparse) != 0;
        if (directory && !reparse && !openAsDir) {
          handle.Dispose();
          handle = OpenRelative(worker, parentDir.Handle, name,
            ReadControl | ReadAttributes | ReadEa | FileListDirectory, share, FileDirectoryFile);
          attrs = ReadAttributesAndTag(worker, handle, out tag);
          directory = (attrs & Directory) != 0;
          reparse = (attrs & Reparse) != 0;
          Require(directory && !reparse, "open-entry");
        }
        uint refused = attrs & ~(directory ? SafeDirectoryAttributes : SafeAttributes);
        Require(!reparse || depth > 0, "reparse-root", 0, refused);
        Require(refused == 0, "unsupported-attributes", 0, refused);
        if (reparse) {
          Require(depth > 0 && ((tag == Junction && directory) || tag == Symlink) &&
            (PrivateStage || insideModules || Links.Contains(relative)), "reparse-point");
        } else {
          insideModules = insideModules || Modules.Contains(relative);
        }

        if (GetFileInformationByHandleEx(handle, FileStreamInfo, worker.Buffer, worker.Buffer.Length)) {
          Require(BitConverter.ToInt32(worker.Buffer, 0) == 0 &&
            BitConverter.ToInt32(worker.Buffer, 4) == 14 &&
            Encoding.Unicode.GetString(worker.Buffer, 24, 14) == "::$DATA",
            "private-stream");
        } else {
          int error = Marshal.GetLastWin32Error();
          Require((directory || reparse) && error == 38, "read-streams", error); // ERROR_HANDLE_EOF
        }
        int eaSize;
        IoStatusBlock eaIosb;
        int eaStatus = NtQueryInformationFile(handle, out eaIosb, out eaSize, 4, NtFileEaInformation);
        Require(eaStatus == 0, "read-extended-attributes", eaStatus);
        Require(eaSize == 0, "private-extended-attributes");
        var security = ReadSecurity(worker, handle);
        CheckSecurity(worker, security, parentDir, directory);
        Interlocked.Increment(ref EntriesDone);

        if (directory && !reparse && !IsPastInspectCutoff(relative)) {
          bool childSelected = selected || (Targets != null && Targets.Contains(relative));
          var dirState = new DirState(
            handle,
            parentDir,
            relative,
            insideModules,
            childSelected,
            depth,
            SerializeSecurity(security),
            CollectInheritedWriteSids(security),
            false,
            false
          );
          List<ChildEntry> firstBatch;
          if (!EnumerateNextBatch(worker, dirState, out firstBatch) || StopRequested) {
            dirState.SeenNames = null;
            return;
          }
          dirState.Batch = firstBatch;
          dirState.NextIndex = 0;
          RegisterOpenDir(dirState);
          transferredToChildDir = true;
          handle = null; // Ownership transferred to dirState.
          lock (Sync) {
            WorkerDeques[workerIndex].AddLast(dirState);
            Monitor.PulseAll(Sync);
          }
        }
      } finally {
        if (handle != null) handle.Dispose();
      }
    }

    bool TryCheckHardlinkCandidate(WorkerState worker, SafeFileHandle parentHandle, string name, out bool isHardlink) {
      isHardlink = false;
      try {
        using (var probe = OpenRelative(worker, parentHandle, name, ReadAttributes,
            ShareReadWrite | ShareDelete, 0u)) {
          if (!GetFileInformationByHandleEx(probe, FileStandardInfo, worker.Buffer, 24)) return false;
          uint links = BitConverter.ToUInt32(worker.Buffer, 16);
          bool isDir = worker.Buffer[21] != 0;
          isHardlink = !isDir && links > 1;
          return true;
        }
      } catch {
        return false;
      }
    }

    void EnqueueDeferredRemoval(DirState parentDir, ChildEntry child) {
      lock (Sync) {
        DeferredRemovals.Enqueue(new DeferredRemoval(parentDir, child));
        if (DeferredRemovals.Count >= 64) {
          DrainingDeferred = true;
        }
        Monitor.PulseAll(Sync);
      }
    }

    // Keep each ancestor open without delete sharing. A reparse point is a leaf, and
    // deletion acts on the very handle inspected, even for read-only store hardlinks.
    void RemoveEntry(
      WorkerState worker,
      int workerIndex,
      DirState parentDir,
      string name,
      string relative,
      bool expectDir,
      bool isRoot,
      int depth,
      bool isDeferredRetry,
      out bool transferredToChildDir,
      out bool deferredRemoval
    ) {
      transferredToChildDir = false;
      deferredRemoval = false;
      bool openAsDir = isRoot || expectDir;
      uint access = Delete | ReadAttributes | (openAsDir ? FileListDirectory : 0u);
      uint openOptions = (!isRoot && expectDir) ? FileDirectoryFile : 0u;
      SafeFileHandle handle;
      try {
        handle = OpenRelative(worker, parentDir.Handle, name, access, ShareReadWrite, openOptions);
      } catch (Refusal err) {
        if (err.Check != "open-entry/32" || openAsDir || isRoot || isDeferredRetry || MaxWorkers <= 1) {
          throw;
        }
        // Two workers deleting hardlink aliases of the same file can collide on DELETE sharing.
        // Defer multi-link aliases to a quiescent serial pass while preserving external-lock refusal.
        bool isHardlink;
        if (TryCheckHardlinkCandidate(worker, parentDir.Handle, name, out isHardlink) && isHardlink) {
          EnqueueDeferredRemoval(parentDir, new ChildEntry(name, relative, false));
          deferredRemoval = true;
          return;
        }
        handle = OpenRelative(worker, parentDir.Handle, name, access, ShareReadWrite, openOptions);
      }
      try {
        uint tag;
        uint attrs = ReadAttributesAndTag(worker, handle, out tag);
        bool directory = (attrs & (Directory | Reparse)) == Directory;
        if (directory && !openAsDir) {
          handle.Dispose();
          handle = OpenRelative(worker, parentDir.Handle, name,
            Delete | ReadAttributes | FileListDirectory, ShareReadWrite, FileDirectoryFile);
          attrs = ReadAttributesAndTag(worker, handle, out tag);
          directory = (attrs & (Directory | Reparse)) == Directory;
          Require(directory, "open-entry");
        }
        if (depth == 0) {
          uint rootVolSerial;
          Require(directory &&
            ReadVolume(handle, true, out rootVolSerial) &&
            rootVolSerial == ParentVolumeSerial &&
            (!HasExpectedVolumeSerial || rootVolSerial == ExpectedVolumeSerial) &&
            (OrdinaryTree || (GetFileInformationByHandleEx(handle, FileIdInfo, worker.Buffer, 24) &&
            BitConverter.ToUInt64(worker.Buffer, 8) == StageId &&
            BitConverter.ToUInt64(worker.Buffer, 16) == 0)),
            "stage-changed");
        }
        Require((attrs & Reparse) == 0 || tag == Symlink ||
          (tag == Junction && (attrs & Directory) != 0), "reparse-point");
        // Partial removal changes directory write times, but cannot create new entries.
        if (Finished != 0) {
          Require(GetFileInformationByHandleEx(handle, FileBasicInfo, worker.Buffer, 40) &&
            BitConverter.ToInt64(worker.Buffer, 0) <= Finished &&
            (directory || BitConverter.ToInt64(worker.Buffer, 16) <= Finished),
            "stage-entry-changed");
        }
        if (directory) {
          var dirState = new DirState(
            handle,
            parentDir,
            relative,
            false,
            true,
            depth,
            null,
            null,
            true,
            false
          );
          List<ChildEntry> firstBatch;
          if (!EnumerateNextBatch(worker, dirState, out firstBatch)) {
            dirState.SeenNames = null;
            if (!StopRequested && !(KeepGitFile && isRoot)) {
              DeleteHandle(worker, handle, relative);
              Interlocked.Increment(ref EntriesDone);
            }
            return;
          }
          if (StopRequested) return;
          dirState.Batch = firstBatch;
          dirState.NextIndex = 0;
          RegisterOpenDir(dirState);
          transferredToChildDir = true;
          handle = null; // Ownership transferred to dirState; deleted post-order in CascadeCompletion.
          lock (Sync) {
            WorkerDeques[workerIndex].AddLast(dirState);
            Monitor.PulseAll(Sync);
          }
          return;
        }
        if (!StopRequested) {
          DeleteHandle(worker, handle, relative);
          Interlocked.Increment(ref EntriesDone);
        }
      } finally {
        if (handle != null) handle.Dispose();
      }
    }

    bool HasDequeWorkLocked() {
      for (int i = 0; i < WorkerDeques.Length; i++) {
        if (WorkerDeques[i].Count > 0) return true;
      }
      return false;
    }

    bool HasPendingWorkLocked() {
      return DeferredRemovals.Count > 0 || HasDequeWorkLocked();
    }

    bool TryDequeueFromDequeLocked(LinkedList<DirState> deque, bool steal, out WorkTask task) {
      task = default(WorkTask);
      string cutoff = StageId == 0 ? FailureCutoff : null;
      while (deque.Count > 0) {
        LinkedListNode<DirState> node = steal ? deque.First : deque.Last;
        DirState dir = node.Value;
        if (cutoff != null && dir.Relative.Length > 0 &&
            StringComparer.Ordinal.Compare(dir.Relative, cutoff) >= 0) {
          deque.Remove(node);
          task.IsPrune = true;
          task.Dir = dir;
          return true;
        }
        if (cutoff != null) {
          while (dir.NextIndex < dir.Batch.Count &&
              StringComparer.Ordinal.Compare(dir.Batch[dir.NextIndex].Relative, cutoff) >= 0) {
            dir.NextIndex++;
          }
        }
        if (dir.NextIndex < dir.Batch.Count) {
          task.Dir = dir;
          task.Child = dir.Batch[dir.NextIndex++];
          dir.PendingChildren++;
          if (dir.NextIndex == dir.Batch.Count && dir.EnumDone) {
            deque.Remove(node);
          }
          return true;
        }
        if (!dir.EnumDone && !dir.EnumInFlight) {
          deque.Remove(node);
          dir.EnumInFlight = true;
          task.IsEnum = true;
          task.Dir = dir;
          return true;
        }
        deque.Remove(node);
      }
      return false;
    }

    bool TryDequeueLocked(int workerIndex, out WorkTask task) {
      task = default(WorkTask);
      if (DeferredInFlight) return false;
      if (DeferredRemovals.Count > 0 && (DrainingDeferred || !HasDequeWorkLocked())) {
        if (BusyWorkers > 0) return false;
        DeferredRemoval deferred = DeferredRemovals.Dequeue();
        if (DeferredRemovals.Count == 0) DrainingDeferred = false;
        DeferredInFlight = true;
        task.IsDeferredRemoval = true;
        task.Dir = deferred.ParentDir;
        task.Child = deferred.Child;
        return true;
      }
      // Owner pops LIFO from its own deque; idle peers steal shallowest work from another deque.
      if (TryDequeueFromDequeLocked(WorkerDeques[workerIndex], false, out task)) return true;
      int total = WorkerDeques.Length;
      for (int offset = 1; offset < total; offset++) {
        int peer = (workerIndex + offset) % total;
        if (TryDequeueFromDequeLocked(WorkerDeques[peer], true, out task)) return true;
      }
      task = default(WorkTask);
      return false;
    }

    void WorkerLoop(int workerIndex, ManualResetEventSlim startGate, int totalWorkers) {
      try {
        if (Interlocked.Increment(ref ReadyWorkers) == totalWorkers) {
          startGate.Set();
        } else {
          startGate.Wait();
        }
        using (var worker = new WorkerState())
        using (var permit = new WorkerPermit(Pool == null ? null : Pool.DirHandle, HostCap, (ProcessId + workerIndex) % HostCap)) {
          permit.RequireAvailable();
          while (true) {
            if (StopRequested) return;
            int currentEffective;
            bool hasWork;
            lock (Sync) {
              currentEffective = EffectiveWorkers;
              hasWork = HasPendingWorkLocked();
              if (!hasWork && BusyWorkers == 0) {
                Monitor.PulseAll(Sync);
                return;
              }
            }
            if (workerIndex >= currentEffective || !hasWork) {
              permit.Release();
              lock (Sync) {
                if (StopRequested) return;
                if (!HasPendingWorkLocked() && BusyWorkers == 0) {
                  Monitor.PulseAll(Sync);
                  return;
                }
                if (workerIndex >= EffectiveWorkers || !HasPendingWorkLocked()) {
                  Monitor.Wait(Sync, 200);
                }
              }
              continue;
            }
            if (!permit.IsHeld) {
              if (!permit.TryAcquireNonBlocking()) {
                permit.RequireAvailable();
                lock (Sync) {
                  if (StopRequested) return;
                  if (!HasPendingWorkLocked() && BusyWorkers == 0) {
                    Monitor.PulseAll(Sync);
                    return;
                  }
                  Monitor.Wait(Sync, workerIndex == 0 ? 25 : 50);
                }
                continue;
              }
            }

            WorkTask task;
            lock (Sync) {
              if (StopRequested) return;
              if (workerIndex >= EffectiveWorkers) continue;
              if (!TryDequeueLocked(workerIndex, out task)) {
                if (!HasPendingWorkLocked() && BusyWorkers == 0) {
                  Monitor.PulseAll(Sync);
                  return;
                }
                Monitor.Wait(Sync, 50);
                continue;
              }
              BusyWorkers++;
            }

            bool transferred = false;
            bool deferred = false;
            try {
              if (task.IsPrune) {
                CascadeCompletion(worker, task.Dir, false, true);
              } else if (task.IsEnum) {
                List<ChildEntry> nextBatch;
                if (EnumerateNextBatch(worker, task.Dir, out nextBatch) && !StopRequested) {
                  lock (Sync) {
                    task.Dir.Batch = nextBatch;
                    task.Dir.NextIndex = 0;
                    task.Dir.EnumInFlight = false;
                    WorkerDeques[workerIndex].AddLast(task.Dir);
                    Monitor.PulseAll(Sync);
                  }
                } else {
                  CascadeCompletion(worker, task.Dir, false, true);
                }
              } else {
                InspectEntry(
                  worker,
                  workerIndex,
                  task.Dir,
                  task.Child.Name,
                  task.Child.Relative,
                  task.Child.ExpectDir,
                  false,
                  task.Dir.InsideModules,
                  task.Dir.Selected,
                  task.Dir.Depth + 1,
                  task.IsDeferredRemoval,
                  out transferred,
                  out deferred
                );
              }
            } catch (Exception error) {
              RecordFailure(error, worker.CurrentPath);
              if (task.IsEnum) {
                if (!StopRequested) {
                  try {
                    CascadeCompletion(worker, task.Dir, false, true);
                  } catch {
                    lock (Sync) {
                      task.Dir.EnumInFlight = false;
                      Monitor.PulseAll(Sync);
                    }
                  }
                } else {
                  lock (Sync) {
                    task.Dir.EnumInFlight = false;
                    Monitor.PulseAll(Sync);
                  }
                }
              }
            } finally {
              if (!task.IsEnum && !task.IsPrune && !transferred && !deferred) {
                try {
                  CascadeCompletion(worker, task.Dir, true, false);
                } catch (Exception error) {
                  RecordFailure(error, worker.CurrentPath);
                }
              }
              lock (Sync) {
                if (task.IsDeferredRemoval) DeferredInFlight = false;
                BusyWorkers--;
                if (BusyWorkers == 0 || StopRequested || task.IsDeferredRemoval) Monitor.PulseAll(Sync);
              }
            }
          }
        }
      } catch (Exception error) {
        RecordFailure(error, ".");
      } finally {
        lock (DoneSync) {
          RunningWorkers--;
          if (RunningWorkers == 0) Monitor.PulseAll(DoneSync);
        }
      }
    }

    public void Execute(string root, string removeStageId, string finished, string expectedVolumeSerial) {
      WalkClock.Start();
      if (!String.IsNullOrEmpty(removeStageId))
        Require(UInt64.TryParse(removeStageId, NumberStyles.None, CultureInfo.InvariantCulture, out StageId) && StageId != 0, "stage-id");
      if (!String.IsNullOrEmpty(finished)) {
        long parsedFinished;
        Require(Int64.TryParse(finished, NumberStyles.None, CultureInfo.InvariantCulture, out parsedFinished) &&
          parsedFinished > 0 && parsedFinished <= Int64.MaxValue - EpochFileTime, "stage-time");
        Finished = parsedFinished + EpochFileTime;
      }
      if (!String.IsNullOrEmpty(expectedVolumeSerial)) {
        uint parsedSerial;
        Require(UInt32.TryParse(expectedVolumeSerial, NumberStyles.None, CultureInfo.InvariantCulture, out parsedSerial),
          "stage-changed");
        ExpectedVolumeSerial = parsedSerial;
        HasExpectedVolumeSerial = true;
      }
      FallbackPath = ".";
      Require(Pool != null, "concurrency-permit");
      using (var initWorker = new WorkerState())
      using (var rootPermit = new WorkerPermit(Pool.DirHandle, HostCap, ProcessId % HostCap)) {
        rootPermit.RequireAvailable();
        long lastWaitProgressMs = 0;
        while (!StopRequested && !rootPermit.TryAcquireNonBlocking()) {
          rootPermit.RequireAvailable();
          long nowMs = WalkClock.ElapsedMilliseconds;
          if (nowMs - lastWaitProgressMs >= ProgressIntervalMs) {
            lastWaitProgressMs = nowMs;
            WriteLine(FormatStatsJson("progress"));
          }
          Thread.Sleep(25);
        }
        if (StopRequested) return;

        string normalizedRoot = root == null ? "" : root.TrimEnd('\\', '/');
        if (OrdinaryTree) {
          Require(StageId != 0 && HasExpectedVolumeSerial, "stage-id");
        } else {
          Require(normalizedRoot.Length >= 3 && normalizedRoot[1] == ':', "volume");
          var drive = new DriveInfo(Path.GetPathRoot(normalizedRoot));
          Require(drive.DriveType == DriveType.Fixed && drive.DriveFormat == "NTFS", "volume");
        }

        string parentDir = Path.GetDirectoryName(normalizedRoot);
        string rootName = Path.GetFileName(normalizedRoot);
        FallbackPath = "..";
        Require(!String.IsNullOrEmpty(parentDir) && !String.IsNullOrEmpty(rootName), "reparse-parent");

        initWorker.CurrentPath = "..";
        string extended = parentDir.StartsWith(@"\\", StringComparison.Ordinal)
          ? @"\\?\UNC\" + parentDir.Substring(2) : @"\\?\" + parentDir;
        SafeFileHandle parentHandle = OpenAbsolute(extended,
          ReadControl | ReadAttributes | FileListDirectory, ShareReadWrite);
        DirState rootParentDir = null;
        try {
          uint parentVolSerial;
          initWorker.CurrentPath = ".";
          FallbackPath = ".";
          Require(ReadVolume(parentHandle, false, out parentVolSerial), "volume");
          ParentVolumeSerial = parentVolSerial;
          initWorker.CurrentPath = "..";
          FallbackPath = "..";
          uint parentTag;
          Require((ReadAttributesAndTag(initWorker, parentHandle, out parentTag) & (Directory | Reparse)) == Directory,
            "reparse-parent");
          RawSecurityDescriptor parentSecurity = StageId == 0 ? ReadSecurity(initWorker, parentHandle) : null;
          rootParentDir = new DirState(
            parentHandle,
            null,
            "..",
            false,
            false,
            -1,
            SerializeSecurity(parentSecurity),
            CollectInheritedWriteSids(parentSecurity),
            false,
            true
          );
          rootParentDir.EnumDone = true;
          rootParentDir.PendingChildren = 1;
          RegisterOpenDir(rootParentDir);
          parentHandle = null; // Owned by rootParentDir.
        } finally {
          if (parentHandle != null) parentHandle.Dispose();
        }

        FallbackPath = ".";
        bool transferred;
        bool deferred;
        try {
          InspectEntry(initWorker, 0, rootParentDir, rootName, "", true, true, false, Targets == null, 0, false, out transferred, out deferred);
        } catch (Exception error) {
          RecordFailure(error, initWorker.CurrentPath);
          throw;
        }
        if (!transferred) {
          CascadeCompletion(initWorker, rootParentDir, true, false);
          Refusal failure;
          string failurePath;
          if (TryGetRecordedFailure(out failure, out failurePath)) throw failure;
          return;
        }
      }

      int workerCount = MaxWorkers;
      var threads = new Thread[workerCount];
      int startedThreads = 0;
      ReadyWorkers = 0;
      using (var startGate = new ManualResetEventSlim(false)) {
        try {
          for (int i = 0; i < workerCount; i++) {
            int index = i;
            var thread = new Thread(delegate() { WorkerLoop(index, startGate, workerCount); });
            thread.IsBackground = true;
            lock (DoneSync) { RunningWorkers++; }
            try {
              thread.Start();
            } catch {
              lock (DoneSync) { RunningWorkers--; }
              throw;
            }
            threads[startedThreads++] = thread;
          }

          long lastProgressMs = 0;
          long lastAdjustMs = 0;
          int waitSliceMs = Math.Min(250, Math.Max(1, ProgressIntervalMs));
          while (true) {
            lock (DoneSync) {
              if (RunningWorkers == 0) break;
              Monitor.Wait(DoneSync, waitSliceMs);
              if (RunningWorkers == 0) break;
            }
            long nowMs = WalkClock.ElapsedMilliseconds;
            if (nowMs - lastAdjustMs >= 250) {
              lastAdjustMs = nowMs;
              AdjustConcurrency(nowMs);
            }
            if (!StopRequested && nowMs - lastProgressMs >= ProgressIntervalMs) {
              lastProgressMs = nowMs;
              WriteLine(FormatStatsJson("progress"));
            }
          }
        } finally {
          // Always release the barrier, wake waiters, and join every started worker before
          // disposing any shared directory handles, even after partial startup or I/O exceptions.
          StopRequested = true;
          startGate.Set();
          lock (Sync) {
            Monitor.PulseAll(Sync);
          }
          for (int i = 0; i < startedThreads; i++) {
            threads[i].Join();
          }
          DisposeAllOpenDirs();
        }
      }

      Refusal recorded;
      string recordedPath;
      if (TryGetRecordedFailure(out recorded, out recordedPath)) {
        throw recorded;
      }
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
$maxWorkers = if ($null -eq $inputData.maxWorkers) { 0 } else { [int]$inputData.maxWorkers }
$hostWorkerCap = if ($null -eq $inputData.hostWorkerCap) { 0 } else { [int]$inputData.hostWorkerCap }
$progressIntervalMs = if ($null -eq $inputData.progressIntervalMs) { 0 } else { [int]$inputData.progressIntervalMs }
$expectedEntries = if ($null -eq $inputData.expectedEntries) { 0L } else { [long]$inputData.expectedEntries }
$budgetMs = if ($null -eq $inputData.budgetMs) { 0L } else { [long]$inputData.budgetMs }
[WorktreeFiles]::Run($inputData.root, [string[]]$inputData.links, [string[]]$inputData.modules, [bool]$inputData.privateStage, $targets, [bool]$inputData.noWriters, $inputData.removeStageId, [bool]$inputData.ordinaryTree, [bool]$inputData.keepGitFile, $inputData.finished, $inputData.expectedVolumeSerial, $maxWorkers, $inputData.hostConcurrencyNamespace, $hostWorkerCap, $progressIntervalMs, $expectedEntries, $budgetMs)
} catch {
  [Console]::Write('powershell-bootstrap')
}
`;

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

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const parseProgressRecord = (
  record: Record<string, unknown>,
  expectedType: "progress" | "done",
): WindowsWorktreeProgress | null => {
  const {
    type,
    entries,
    rate,
    elapsedMs,
    workers,
    maxWorkers,
    activeWalkers,
    peakInFlight,
    openDirs,
    peakOpenDirs,
    queueDepth,
    avgOpenMs,
    cpuMs,
    projectedTotalMs,
    projectedOverrunMs,
  } = record;
  if (type !== expectedType) return null;
  if (
    !isNonNegativeFinite(entries) ||
    !isNonNegativeFinite(rate) ||
    !isNonNegativeFinite(elapsedMs) ||
    !isNonNegativeFinite(workers) ||
    !isNonNegativeFinite(maxWorkers) ||
    !isNonNegativeFinite(activeWalkers) ||
    !isNonNegativeFinite(peakInFlight) ||
    !isNonNegativeFinite(openDirs) ||
    !isNonNegativeFinite(peakOpenDirs) ||
    !isNonNegativeFinite(queueDepth) ||
    !isNonNegativeFinite(avgOpenMs) ||
    typeof cpuMs !== "number" ||
    !Number.isFinite(cpuMs) ||
    cpuMs < -1
  ) {
    return null;
  }
  if (projectedTotalMs !== undefined && !isNonNegativeFinite(projectedTotalMs)) return null;
  if (projectedOverrunMs !== undefined && !isNonNegativeFinite(projectedOverrunMs)) return null;
  return {
    type: expectedType,
    entries,
    rate,
    elapsedMs,
    workers,
    maxWorkers,
    activeWalkers,
    peakInFlight,
    openDirs,
    peakOpenDirs,
    queueDepth,
    avgOpenMs,
    cpuMs,
    ...(projectedTotalMs !== undefined ? { projectedTotalMs } : {}),
    ...(projectedOverrunMs !== undefined ? { projectedOverrunMs } : {}),
  };
};

const parseRefusalRecord = (record: Record<string, unknown>): WindowsWorktreeRefusal | null => {
  for (const key of Object.keys(record)) {
    if (key !== "type" && key !== "check" && key !== "bits" && key !== "path") {
      return null;
    }
  }
  if (record.type !== undefined && record.type !== "refusal") return null;
  const { check, bits, path } = record;
  if (typeof check !== "string" || check === "verified" || !inspectionCheckPattern.test(check)) {
    return null;
  }
  if (
    bits !== undefined &&
    (typeof bits !== "number" || !Number.isInteger(bits) || bits <= 0 || bits > 0xffffffff)
  ) {
    return null;
  }
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    (check === "unsupported-attributes" && bits === undefined)
  ) {
    return null;
  }
  return {
    check,
    ...(bits !== undefined ? { refusedAttributes: bits } : {}),
    entryPath: path,
  };
};

type ParsedWalkerLine =
  | { readonly kind: "progress"; readonly event: WindowsWorktreeProgress }
  | { readonly kind: "done"; readonly event: WindowsWorktreeProgress }
  | { readonly kind: "refusal"; readonly refusal: WindowsWorktreeRefusal }
  | { readonly kind: "invalid" };

const parseWalkerLine = (line: string): ParsedWalkerLine => {
  if (!line.startsWith("{") || !line.endsWith("}")) return { kind: "invalid" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "invalid" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.type === "progress") {
    const event = parseProgressRecord(record, "progress");
    return event ? { kind: "progress", event } : { kind: "invalid" };
  }
  if (record.type === "done") {
    const event = parseProgressRecord(record, "done");
    return event ? { kind: "done", event } : { kind: "invalid" };
  }
  const refusal = parseRefusalRecord(record);
  return refusal ? { kind: "refusal", refusal } : { kind: "invalid" };
};

/**
 * Derives a walk's scan timeout from expected entry count and the shared setup step limit so
 * callers do not duplicate fixed timeouts. Returns 0 when `maxBudgetMs` is already exhausted.
 */
export const windowsWalkBudgetMs = (options?: {
  readonly expectedEntries?: number | undefined;
  readonly maxBudgetMs?: number | undefined;
}) => {
  const rawMax = options?.maxBudgetMs ?? SETUP_STEP_LIMIT_MS;
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 0;
  const maxBudgetMs = Math.floor(rawMax);
  const expectedEntries = options?.expectedEntries;
  if (expectedEntries === undefined || !Number.isFinite(expectedEntries) || expectedEntries <= 0) {
    return maxBudgetMs;
  }
  const minBudgetMs = Math.min(maxBudgetMs, WINDOWS_WALK_BUDGET_FLOOR_MS);
  const derivedMs = Math.ceil((expectedEntries / WINDOWS_WALK_MIN_RATE_PER_SEC) * 1000);
  return Math.max(minBudgetMs, Math.min(maxBudgetMs, derivedMs));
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
    case "scan-timeout":
    case "bootstrap-timeout":
    case "scan-aborted":
      return {};
    case "concurrency-permit":
      return {
        tool: String.raw`Windows PowerShell with write access to %LOCALAPPDATA%\CodeShip\worktree-walk-permits`,
      };
    case "powershell-spawn":
    case "powershell-process":
    case "powershell-exit":
    case "powershell-killed":
    case "powershell-bootstrap":
    case "powershell-input":
    case "powershell-output":
    case "powershell-output-limit":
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
    if (check === "scan-timeout" || check === "bootstrap-timeout") this.name = "TimeoutError";
  }
}

const windowsWalkAbortError = (signal: AbortSignal) => {
  const timeoutAbort = signal.reason instanceof Error && signal.reason.name === "TimeoutError";
  return new WindowsWorktreeInspectionError(timeoutAbort ? "scan-timeout" : "scan-aborted");
};

const runWindowsWorktreeFiles = (
  root: string,
  options: WindowsWorktreeWalkOptions & WindowsWorktreeRemovalOptions,
  removeStageId?: bigint,
  finishedNs?: bigint,
) =>
  new Promise<void>((resolve, reject) => {
    const systemRoot = process.env.SystemRoot;
    const share = options.ordinaryTree && /^\\\\(?![?.]\\)[^\\]+\\[^\\]+\\.+/.test(root);
    if (!windowsSetupHost || !systemRoot || (!/^[a-z]:\\/i.test(root) && !share)) {
      reject(new WindowsWorktreeInspectionError("local-ntfs-required"));
      return;
    }
    const { signal } = options;
    if (signal?.aborted) {
      reject(windowsWalkAbortError(signal));
      return;
    }

    const scanTimeoutMs =
      options.scanTimeoutMs ?? windowsWalkBudgetMs({ expectedEntries: options.expectedEntries });
    if (scanTimeoutMs <= 0) {
      reject(new WindowsWorktreeInspectionError("scan-timeout"));
      return;
    }
    const totalTimeoutMs = options.totalTimeoutMs ?? SETUP_STEP_LIMIT_MS;
    if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0) {
      reject(new WindowsWorktreeInspectionError("scan-timeout"));
      return;
    }
    const totalDeadlineMs = performance.now() + totalTimeoutMs;
    const remainingMs = () => Math.floor(totalDeadlineMs - performance.now());
    const progressIntervalMs = options.progressIntervalMs ?? SETUP_HEARTBEAT_MS;

    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(
        NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(inspect, "utf16le").toString("base64"),
        ],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          ...(removeStageId === undefined ? {} : { cwd: systemRoot }),
        },
      );
    } catch {
      reject(new WindowsWorktreeInspectionError("powershell-spawn"));
      return;
    }

    let settled = false;
    let closed = false;
    child.on("close", () => {
      closed = true;
    });
    let ready = false;
    let lineBuffer = "";
    let doneEvent: WindowsWorktreeProgress | undefined;
    let refusalEvent: WindowsWorktreeRefusal | undefined;
    let protocolInvalid = false;
    let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
    let scanTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(bootstrapTimer);
      clearTimeout(scanTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: WindowsWorktreeInspectionError, killChild = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Even after the first error the native threads may still be deleting siblings.
      if (removeStageId !== undefined && !closed) child.on("close", () => reject(error));
      else reject(error);
      if (killChild) {
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      }
    };

    const reportProgress = (event: WindowsWorktreeProgress) => {
      try {
        options.onProgress?.(event);
      } catch {
        // Only the walk's own result decides whether the files are safe.
      }
    };

    const onAbort = () => {
      if (signal) fail(windowsWalkAbortError(signal), true);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const { links = [], modules = [], privateStage = false, targets } = options;
    const buildPayload = (budgetMs: number) =>
      // PowerShell 5.1 can read redirected stdin in the console codepage.
      JSON.stringify({
        root,
        links,
        modules,
        privateStage,
        targets,
        noWriters: options.noWriters,
        removeStageId: removeStageId?.toString(),
        ordinaryTree: options.ordinaryTree,
        keepGitFile: options.keepGitFile,
        finished: finishedNs === undefined ? undefined : (finishedNs / 100n).toString(),
        expectedVolumeSerial: options.expectedVolumeSerial?.toString(),
        maxWorkers: options.maxWorkers,
        hostConcurrencyNamespace: options.hostConcurrencyNamespace,
        hostWorkerCap: options.hostWorkerCap,
        progressIntervalMs,
        expectedEntries: options.expectedEntries,
        budgetMs,
      }).replace(
        /[^\x20-\x7e]/g,
        (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
      );

    const handleLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "powershell-bootstrap") {
        fail(new WindowsWorktreeInspectionError("powershell-bootstrap"), true);
        return;
      }
      if (!ready) {
        if (line === readyMarker) {
          ready = true;
          clearTimeout(bootstrapTimer);
          const effectiveScanMs = Math.min(scanTimeoutMs, remainingMs());
          if (effectiveScanMs <= 0) {
            fail(new WindowsWorktreeInspectionError("scan-timeout"), true);
            return;
          }
          // PowerShell startup and Add-Type can dominate wall time on a busy host.
          scanTimer = setTimeout(() => {
            fail(new WindowsWorktreeInspectionError("scan-timeout"), true);
          }, effectiveScanMs);
          try {
            child.stdin?.end(buildPayload(effectiveScanMs));
          } catch {
            fail(new WindowsWorktreeInspectionError("powershell-input"), true);
          }
          return;
        }
        protocolInvalid = true;
        return;
      }
      if (line.length === 0) return;
      if (doneEvent || refusalEvent) {
        protocolInvalid = true;
        return;
      }
      const parsed = parseWalkerLine(line);
      if (parsed.kind === "progress") {
        reportProgress(parsed.event);
        return;
      }
      if (parsed.kind === "done") {
        doneEvent = parsed.event;
        return;
      }
      if (parsed.kind === "refusal") {
        refusalEvent = parsed.refusal;
        return;
      }
      protocolInvalid = true;
    };

    child.on("error", () => fail(new WindowsWorktreeInspectionError("powershell-spawn")));
    child.stdin?.on("error", () =>
      fail(new WindowsWorktreeInspectionError("powershell-input"), true),
    );
    child.stdout?.on("error", () =>
      fail(new WindowsWorktreeInspectionError("powershell-output"), true),
    );
    child.stderr?.on("error", () =>
      fail(new WindowsWorktreeInspectionError("powershell-output"), true),
    );
    const remainingBootstrapMs = remainingMs();
    if (remainingBootstrapMs <= 0) {
      fail(new WindowsWorktreeInspectionError("bootstrap-timeout"), true);
      return;
    }
    bootstrapTimer = setTimeout(() => {
      fail(new WindowsWorktreeInspectionError("bootstrap-timeout"), true);
    }, remainingBootstrapMs);
    // PowerShell blocks once nobody reads a full pipe.
    child.stderr?.resume();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      lineBuffer += chunk.toString();
      let newline = lineBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          fail(new WindowsWorktreeInspectionError("powershell-output-limit"), true);
          return;
        }
        handleLine(line);
        if (settled) return;
        newline = lineBuffer.indexOf("\n");
      }
      if (Buffer.byteLength(lineBuffer) > MAX_LINE_BYTES) {
        fail(new WindowsWorktreeInspectionError("powershell-output-limit"), true);
      }
    });
    child.on("close", (code, exitSignal) => {
      if (settled) return;
      const trailing = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
      lineBuffer = "";
      if (trailing.length > 0) handleLine(trailing);
      if (settled) return;
      if (exitSignal) {
        fail(new WindowsWorktreeInspectionError("powershell-killed"));
      } else if (code !== 0) {
        fail(
          new WindowsWorktreeInspectionError(
            code === null ? "powershell-process" : `powershell-exit/${code}`,
          ),
        );
      } else if (!ready || protocolInvalid) {
        fail(new WindowsWorktreeInspectionError("incomplete-result"));
      } else if (refusalEvent) {
        fail(new WindowsWorktreeInspectionError(refusalEvent.check, refusalEvent));
      } else if (doneEvent) {
        settled = true;
        cleanup();
        reportProgress(doneEvent);
        resolve();
      } else {
        fail(new WindowsWorktreeInspectionError("incomplete-result"));
      }
    });

    // The full native source exceeds CreateProcess's command-line limit when encoded as UTF-16.
    try {
      child.stdin?.write(Buffer.from(worktreeFiles).toString("base64") + "\n");
    } catch {
      fail(new WindowsWorktreeInspectionError("powershell-input"), true);
    }
  });

export const checkWindowsWorktreeFiles = (root: string, options: WindowsWorktreeWalkOptions = {}) =>
  runWindowsWorktreeFiles(root, options);

export const removeWindowsDependencyStage = (
  stage: string,
  id: bigint,
  finishedNs?: bigint,
  options: WindowsWorktreeRemovalOptions = {},
) => runWindowsWorktreeFiles(stage, options, id, finishedNs);
