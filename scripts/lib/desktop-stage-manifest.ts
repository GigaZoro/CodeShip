// @effect-diagnostics nodeBuiltinImport:off - Streaming SHA-256 and lstat/asar inspection for staged release verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as Asar from "@electron/asar";
import * as Effect from "effect/Effect";
import Plist from "plist";
import * as Schema from "effect/Schema";

export const UNSIGNED_APP_MANIFEST_FILE = "unsigned-app-manifest.json";
export const SERVER_COMPILE_CACHE_DIR = "server-compile-cache";

type DesktopPlatform = "mac" | "win" | "linux";

const ExecutableFormat = Schema.Literals(["macho", "pe"]);
export type ExecutableFormat = typeof ExecutableFormat.Type;

const ManifestFileEntry = Schema.Struct({
  kind: Schema.Literal("file"),
  sha256: Schema.String,
  executableFormat: Schema.optional(ExecutableFormat),
});

const ManifestSymlinkEntry = Schema.Struct({
  kind: Schema.Literal("symlink"),
  target: Schema.String,
});

const ManifestEntry = Schema.Union([ManifestFileEntry, ManifestSymlinkEntry]);

const AsarFileEntry = Schema.Struct({
  kind: Schema.Literal("file"),
  sha256: Schema.String,
});

const AsarLinkEntry = Schema.Struct({
  kind: Schema.Literal("link"),
  link: Schema.String,
});

// An unpacked entry's bytes live in app.asar.unpacked, which the file walk verifies, and codesign
// rewrites its Mach-O files there; the asar only has to keep it unpacked.
const AsarUnpackedEntry = Schema.Struct({
  kind: Schema.Literal("unpacked"),
});

const AsarEntry = Schema.Union([AsarFileEntry, AsarLinkEntry, AsarUnpackedEntry]);

export const UnsignedAppManifest = Schema.Struct({
  format: Schema.Literal(1),
  files: Schema.Record(Schema.String, ManifestEntry),
  asarFiles: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, AsarEntry))),
  /** Raw UTF-8 package.json from app.asar, used to verify macOS signing-only metadata additions. */
  asarPackageJson: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Raw macOS Info.plist, whose asar integrity hash changes when the package phase edits package.json. */
  macInfoPlist: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type UnsignedAppManifest = typeof UnsignedAppManifest.Type;

const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(UnsignedAppManifest));
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(UnsignedAppManifest));

export class UnsignedAppManifestError extends Schema.TaggedError<UnsignedAppManifestError>()(
  "UnsignedAppManifestError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class SignedAppDigestMismatchError extends Schema.TaggedError<SignedAppDigestMismatchError>()(
  "SignedAppDigestMismatchError",
  {
    signedAppRootDir: Schema.String,
    issues: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const preview = this.issues.slice(0, 20).join("\n  - ");
    const remaining = this.issues.length > 20 ? `\n  ... and ${this.issues.length - 20} more` : "";
    return `Signed app at ${this.signedAppRootDir} diverged from the unsigned stage manifest:\n  - ${preview}${remaining}`;
  }
}

/**
 * Detects Mach-O (32/64-bit, big/little endian, fat/fat64) and Windows PE binaries from file headers.
 * For 0xcafebabe (shared with Java .class files), requires nfat_arch to be in 1..32.
 */
export function detectExecutableFormat(header: Uint8Array): ExecutableFormat | undefined {
  if (header.length >= 4) {
    const magicBE =
      ((header[0]! << 24) | (header[1]! << 16) | (header[2]! << 8) | header[3]!) >>> 0;
    if (
      magicBE === 0xfeedface ||
      magicBE === 0xcefaedfe ||
      magicBE === 0xfeedfacf ||
      magicBE === 0xcffaedfe ||
      magicBE === 0xbebafeca ||
      magicBE === 0xbfbafeca ||
      magicBE === 0xcafebabf
    ) {
      return "macho";
    }
    if (magicBE === 0xcafebabe && header.length >= 8) {
      const nfatArch =
        ((header[4]! << 24) | (header[5]! << 16) | (header[6]! << 8) | header[7]!) >>> 0;
      if (nfatArch >= 1 && nfatArch <= 32) {
        return "macho";
      }
    }
  }
  if (header.length >= 0x40 && header[0] === 0x4d && header[1] === 0x5a) {
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const peOffset = view.getUint32(0x3c, true);
    if (
      peOffset + 4 <= header.length &&
      header[peOffset] === 0x50 &&
      header[peOffset + 1] === 0x45 &&
      header[peOffset + 2] === 0x00 &&
      header[peOffset + 3] === 0x00
    ) {
      return "pe";
    }
  }
  return undefined;
}

async function detectExecutableFormatFromFile(
  filePath: string,
): Promise<ExecutableFormat | undefined> {
  const handle = await NodeFSP.open(filePath, "r");
  try {
    const probe = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    const head = probe.subarray(0, bytesRead);
    const quick = detectExecutableFormat(head);
    if (quick !== undefined) return quick;
    // Handle PE files whose e_lfanew points past the initial 4 KiB window.
    if (bytesRead >= 0x40 && head[0] === 0x4d && head[1] === 0x5a) {
      const peOffset = head.readUInt32LE(0x3c);
      if (peOffset >= 0x40 && peOffset <= 1024 * 1024) {
        const sig = Buffer.alloc(4);
        const { bytesRead: sigRead } = await handle.read(sig, 0, 4, peOffset);
        if (
          sigRead === 4 &&
          sig[0] === 0x50 &&
          sig[1] === 0x45 &&
          sig[2] === 0x00 &&
          sig[3] === 0x00
        ) {
          return "pe";
        }
      }
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function sha256Bytes(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function toPosixRelative(rootDir: string, fullPath: string): string {
  return NodePath.relative(rootDir, fullPath).split(NodePath.sep).join("/");
}

export function isCodeSignaturePath(relPath: string): boolean {
  const segments = relPath.split("/");
  if (segments.includes("_CodeSignature")) return true;
  if (
    segments.length >= 3 &&
    segments[0]!.endsWith(".app") &&
    segments[1] === "Contents" &&
    segments[2] === "CodeResources"
  ) {
    return true;
  }
  return false;
}

/**
 * Files electron-builder's installer targets write into the unpacked app after the stage's `dir`
 * pack, so the stage manifest cannot hold them. app-update.yml is handled separately.
 * Windows: NSIS copies the elevate helper. Linux: the deb/rpm/pacman target writes package-type
 * for the updater and an AppArmor profile.
 */
export const ELECTRON_BUILDER_TARGET_ADDED_FILES = {
  mac: [],
  win: ["resources/elevate.exe"],
  linux: ["resources/package-type", "resources/apparmor-profile"],
} as const satisfies Record<DesktopPlatform, ReadonlyArray<string>>;

/**
 * What a target-added file must contain: these exact bytes, or the source PE with at most an
 * Authenticode signature added (electron-builder signs elevate.exe with the app's signing hook).
 */
export type TargetAddedFile =
  | { readonly relPath: string; readonly kind: "exact"; readonly content: Uint8Array }
  | { readonly relPath: string; readonly kind: "signed-copy-of-pe"; readonly sourcePath: string };

/**
 * The PE bytes an Authenticode signature covers: the image before the certificate table, with the
 * CheckSum and security directory entry zeroed. Undefined when the file is not a PE whose
 * certificate table (if any) is a PKCS#7 WIN_CERTIFICATE at the end of the file, where signing puts it.
 */
function authenticodeImage(bytes: Buffer): Buffer | undefined {
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) return undefined;
  const peOffset = bytes.readUInt32LE(0x3c);
  if (peOffset + 24 > bytes.length || bytes.readUInt32BE(peOffset) !== 0x50450000) return undefined;
  const optionalHeader = peOffset + 24;
  const optionalHeaderEnd = optionalHeader + bytes.readUInt16LE(peOffset + 20);
  if (optionalHeaderEnd > bytes.length || optionalHeader + 2 > optionalHeaderEnd) return undefined;
  const magic = bytes.readUInt16LE(optionalHeader);
  const dataDirectories =
    magic === 0x10b ? optionalHeader + 96 : magic === 0x20b ? optionalHeader + 112 : undefined;
  if (dataDirectories === undefined) return undefined;
  const securityDirectory = dataDirectories + 4 * 8;
  if (securityDirectory + 8 > optionalHeaderEnd || bytes.readUInt32LE(dataDirectories - 4) < 5) {
    return undefined;
  }
  const certificateOffset = bytes.readUInt32LE(securityDirectory);
  const certificateSize = bytes.readUInt32LE(securityDirectory + 4);
  let imageEnd = bytes.length;
  if (certificateSize !== 0) {
    const certificateEnd = certificateOffset + certificateSize;
    if (
      certificateOffset < optionalHeaderEnd ||
      certificateOffset % 8 !== 0 ||
      certificateSize < 8 ||
      certificateEnd > bytes.length ||
      bytes.readUInt32LE(certificateOffset) < 8 ||
      bytes.readUInt32LE(certificateOffset) > certificateSize ||
      bytes.readUInt16LE(certificateOffset + 4) !== 0x0200 ||
      bytes.readUInt16LE(certificateOffset + 6) !== 0x0002 ||
      bytes.length - certificateEnd >= 8 ||
      bytes.subarray(certificateEnd).some((byte) => byte !== 0)
    ) {
      return undefined;
    }
    imageEnd = certificateOffset;
  }
  const image = Buffer.from(bytes.subarray(0, imageEnd));
  image.fill(0, optionalHeader + 64, optionalHeader + 68);
  image.fill(0, securityDirectory, securityDirectory + 8);
  return image;
}

/** Signing may pad the image with up to 7 zero bytes so the certificate table starts 8-aligned. */
function isSignedCopyOfPe(signed: Buffer, source: Buffer): boolean {
  const signedImage = authenticodeImage(signed);
  const sourceImage = authenticodeImage(source);
  if (signedImage === undefined || sourceImage === undefined) return false;
  const padding = signedImage.length - sourceImage.length;
  return (
    padding >= 0 &&
    padding < 8 &&
    signedImage.subarray(0, sourceImage.length).equals(sourceImage) &&
    signedImage.subarray(sourceImage.length).every((byte) => byte === 0)
  );
}

async function targetAddedFileIssue(
  rule: TargetAddedFile,
  fullPath: string,
): Promise<string | undefined> {
  const actual = await NodeFSP.readFile(fullPath);
  if (rule.kind === "exact") {
    return actual.equals(rule.content)
      ? undefined
      : `${rule.relPath}: content differs from what electron-builder generates`;
  }
  return isSignedCopyOfPe(actual, await NodeFSP.readFile(rule.sourcePath))
    ? undefined
    : `${rule.relPath}: not a signed copy of electron-builder's ${rule.sourcePath}`;
}

function isMacInfoPlistPath(relPath: string): boolean {
  const segments = relPath.split("/");
  return (
    segments.length === 3 &&
    segments[0]!.endsWith(".app") &&
    segments[1] === "Contents" &&
    segments[2] === "Info.plist"
  );
}

// Same digest electron-builder writes to ElectronAsarIntegrity (app-builder-lib asar/integrity.js).
function asarHeaderSha256(asarPath: string): string {
  return NodeCrypto.createHash("sha256")
    .update(Asar.getRawHeader(asarPath).headerString)
    .digest("hex");
}

function verifyMacInfoPlistOnlyChangedSigningMetadata(input: {
  readonly relPath: string;
  readonly stagedRaw: string | undefined;
  readonly signedPath: string;
  readonly signedAsarPath: string;
  readonly allowTeamId: boolean;
}): ReadonlyArray<string> {
  if (input.stagedRaw === undefined) return [`${input.relPath}: missing staged Info.plist content`];
  const staged = Plist.parse(input.stagedRaw) as Record<string, unknown>;
  const signed = Plist.parse(NodeFS.readFileSync(input.signedPath, "utf8")) as Record<
    string,
    unknown
  >;
  const issues: Array<string> = [];
  const expectedIntegrity = {
    "Resources/app.asar": { algorithm: "SHA256", hash: asarHeaderSha256(input.signedAsarPath) },
  };
  if (!stableJsonEqual(signed.ElectronAsarIntegrity, expectedIntegrity)) {
    issues.push(`${input.relPath}: ElectronAsarIntegrity does not match the signed app.asar`);
  }
  const { ElectronAsarIntegrity: _stagedIntegrity, ...stagedRest } = staged;
  const { ElectronAsarIntegrity: _signedIntegrity, ...signedRest } = signed;
  if (input.allowTeamId && staged.ElectronTeamID === undefined) {
    const teamId = signedRest.ElectronTeamID;
    if (typeof teamId === "string" && teamId.length > 0) delete signedRest.ElectronTeamID;
  }
  if (!stableJsonEqual(stagedRest, signedRest)) {
    issues.push(`${input.relPath}: changed keys other than ElectronAsarIntegrity/ElectronTeamID`);
  }
  return issues;
}

export function isAppUpdateYmlPath(relPath: string, platform: DesktopPlatform): boolean {
  const segments = relPath.split("/");
  if (platform === "mac") {
    return (
      segments.length === 4 &&
      segments[0]!.endsWith(".app") &&
      segments[1] === "Contents" &&
      segments[2] === "Resources" &&
      segments[3] === "app-update.yml"
    );
  }
  return relPath === "resources/app-update.yml";
}

export function isEmbeddedProvisioningProfilePath(relPath: string): boolean {
  const segments = relPath.split("/");
  return (
    segments.length === 3 &&
    segments[0]!.endsWith(".app") &&
    segments[1] === "Contents" &&
    segments[2] === "embedded.provisionprofile"
  );
}

function isMacAppAsarPath(relPath: string): boolean {
  const segments = relPath.split("/");
  return (
    segments.length === 4 &&
    segments[0]!.endsWith(".app") &&
    segments[1] === "Contents" &&
    segments[2] === "Resources" &&
    segments[3] === "app.asar"
  );
}

function inspectAsarArchive(asarPath: string): {
  readonly entries: Record<string, typeof AsarEntry.Type>;
  readonly packageJson?: string;
} {
  const entries: Record<string, typeof AsarEntry.Type> = {};
  let packageJson: string | undefined;
  // @electron/asar caches each archive's header by path; a repack at the same path must be reread.
  Asar.uncache(asarPath);
  const rawList = Asar.listPackage(asarPath, { isPack: false });
  const sorted = [...rawList].sort();
  for (const rawEntry of sorted) {
    // asar lists and looks up entries with the host separator (`\apps\…` on Windows);
    // the manifest keys stay POSIX so stage and package runners on any OS compare equal.
    const archivePath = rawEntry.replace(/^[\\/]+/, "");
    if (!archivePath) continue;
    const normalized = archivePath.split(NodePath.sep).join("/");
    const stat = Asar.statFile(asarPath, archivePath, false);
    if ("files" in stat && stat.files !== undefined) {
      continue;
    }
    if ("link" in stat && typeof stat.link === "string") {
      entries[normalized] = { kind: "link", link: stat.link };
      continue;
    }
    if ("unpacked" in stat && stat.unpacked === true) {
      entries[normalized] = { kind: "unpacked" };
      continue;
    }
    const content = Asar.extractFile(asarPath, archivePath);
    entries[normalized] = { kind: "file", sha256: sha256Bytes(content) };
    if (normalized === "package.json") {
      packageJson = content.toString("utf8");
    }
  }
  return packageJson === undefined ? { entries } : { entries, packageJson };
}

export interface UnpackedAppLocation {
  readonly dirName: string;
  readonly fullPath: string;
  readonly resourcesDir: string;
}

export const findUnpackedAppDir = Effect.fn("desktopStageManifest.findUnpackedAppDir")(function* (
  stageDistDir: string,
  platform: DesktopPlatform,
) {
  return yield* Effect.tryPromise({
    try: async (): Promise<UnpackedAppLocation> => {
      const entries = (await NodeFSP.readdir(stageDistDir)).sort();
      if (platform === "mac") {
        for (const entry of entries) {
          if (!entry.startsWith("mac")) continue;
          const candidate = NodePath.join(stageDistDir, entry);
          const stat = await NodeFSP.lstat(candidate);
          if (!stat.isDirectory()) continue;
          const children = (await NodeFSP.readdir(candidate)).sort();
          const appBundle = children.find((child) => child.endsWith(".app"));
          if (appBundle !== undefined) {
            return {
              dirName: entry,
              fullPath: candidate,
              resourcesDir: NodePath.join(candidate, appBundle, "Contents", "Resources"),
            };
          }
        }
        throw new Error(`No macOS unpacked .app directory found under ${stageDistDir}`);
      }
      const prefix = platform === "win" ? "win" : "linux";
      for (const entry of entries) {
        if (!entry.startsWith(prefix) || !entry.endsWith("unpacked")) continue;
        const candidate = NodePath.join(stageDistDir, entry);
        const stat = await NodeFSP.lstat(candidate);
        if (!stat.isDirectory()) continue;
        return {
          dirName: entry,
          fullPath: candidate,
          resourcesDir: NodePath.join(candidate, "resources"),
        };
      }
      throw new Error(`No ${platform} unpacked directory found under ${stageDistDir}`);
    },
    catch: (cause) =>
      new UnsignedAppManifestError({
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
});

async function walkTree(
  rootDir: string,
  currentDir: string,
  out: Array<{ readonly relPath: string; readonly fullPath: string; readonly isSymlink: boolean }>,
): Promise<void> {
  const entries = (await NodeFSP.readdir(currentDir)).sort();
  for (const name of entries) {
    const fullPath = NodePath.join(currentDir, name);
    const stat = await NodeFSP.lstat(fullPath);
    if (stat.isSymbolicLink()) {
      out.push({ relPath: toPosixRelative(rootDir, fullPath), fullPath, isSymlink: true });
    } else if (stat.isDirectory()) {
      await walkTree(rootDir, fullPath, out);
    } else if (stat.isFile()) {
      out.push({ relPath: toPosixRelative(rootDir, fullPath), fullPath, isSymlink: false });
    }
  }
}

export const captureUnsignedAppManifest = Effect.fn(
  "desktopStageManifest.captureUnsignedAppManifest",
)(function* (appRootDir: string) {
  return yield* Effect.tryPromise({
    try: async (): Promise<UnsignedAppManifest> => {
      const items: Array<{
        readonly relPath: string;
        readonly fullPath: string;
        readonly isSymlink: boolean;
      }> = [];
      await walkTree(appRootDir, appRootDir, items);
      items.sort((a, b) => a.relPath.localeCompare(b.relPath));

      const files: Record<string, typeof ManifestEntry.Type> = {};
      const asarFiles: Record<string, Record<string, typeof AsarEntry.Type>> = {};
      const asarPackageJson: Record<string, string> = {};
      const macInfoPlist: Record<string, string> = {};

      for (const item of items) {
        if (item.isSymlink) {
          files[item.relPath] = {
            kind: "symlink",
            target: await NodeFSP.readlink(item.fullPath),
          };
          continue;
        }
        const [sha256, executableFormat] = await Promise.all([
          sha256File(item.fullPath),
          detectExecutableFormatFromFile(item.fullPath),
        ]);
        files[item.relPath] = {
          kind: "file",
          sha256,
          ...(executableFormat === undefined ? {} : { executableFormat }),
        };
        if (isMacAppAsarPath(item.relPath)) {
          const inspected = inspectAsarArchive(item.fullPath);
          asarFiles[item.relPath] = inspected.entries;
          if (inspected.packageJson !== undefined) {
            asarPackageJson[item.relPath] = inspected.packageJson;
          }
        }
        if (isMacInfoPlistPath(item.relPath)) {
          macInfoPlist[item.relPath] = await NodeFSP.readFile(item.fullPath, "utf8");
        }
      }

      for (const [asarRelPath, entries] of Object.entries(asarFiles)) {
        for (const [entryPath, entry] of Object.entries(entries)) {
          if (
            entry.kind === "unpacked" &&
            files[`${asarRelPath}.unpacked/${entryPath}`] === undefined
          ) {
            throw new Error(
              `${asarRelPath}!/${entryPath} is unpacked but missing from ${asarRelPath}.unpacked`,
            );
          }
        }
      }

      return {
        format: 1,
        files,
        ...(Object.keys(asarFiles).length === 0 ? {} : { asarFiles }),
        ...(Object.keys(asarPackageJson).length === 0 ? {} : { asarPackageJson }),
        ...(Object.keys(macInfoPlist).length === 0 ? {} : { macInfoPlist }),
      };
    },
    catch: (cause) =>
      new UnsignedAppManifestError({
        detail: `Failed to capture unsigned app manifest from ${appRootDir}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
});

export const writeUnsignedAppManifest = Effect.fn("desktopStageManifest.writeUnsignedAppManifest")(
  function* (manifestPath: string, manifest: UnsignedAppManifest) {
    const encoded = yield* encodeManifest(manifest);
    yield* Effect.tryPromise({
      try: () => NodeFSP.writeFile(manifestPath, `${encoded}\n`, "utf8"),
      catch: (cause) =>
        new UnsignedAppManifestError({
          detail: `Failed to write manifest ${manifestPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
  },
);

export const readUnsignedAppManifest = Effect.fn("desktopStageManifest.readUnsignedAppManifest")(
  function* (manifestPath: string) {
    const raw = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(manifestPath, "utf8"),
      catch: (cause) =>
        new UnsignedAppManifestError({
          detail: `Missing or unreadable unsigned app manifest at ${manifestPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    return yield* decodeManifest(raw).pipe(
      Effect.mapError(
        (cause) =>
          new UnsignedAppManifestError({
            detail: `Invalid unsigned app manifest at ${manifestPath}: ${String(cause)}`,
          }),
      ),
    );
  },
);

export interface MacPackageJsonSigningOverrides {
  readonly t3codeWebAuthn?: unknown;
  readonly t3codeAppleTeamSigned?: boolean;
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([k1], [k2]) => k1.localeCompare(k2))
          .map(([k, v]) => [k, normalize(v)]),
      );
    }
    return value;
  };
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function verifyMacAsarOnlyChangedSigningMetadata(input: {
  readonly relPath: string;
  readonly signedAsarPath: string;
  readonly stagedEntries: Record<string, typeof AsarEntry.Type>;
  readonly stagedPackageJsonRaw: string | undefined;
  readonly overrides: MacPackageJsonSigningOverrides;
}): ReadonlyArray<string> {
  const issues: Array<string> = [];
  const signed = inspectAsarArchive(input.signedAsarPath);
  const allKeys = new Set([...Object.keys(input.stagedEntries), ...Object.keys(signed.entries)]);
  for (const key of [...allKeys].sort()) {
    const expected = input.stagedEntries[key];
    const actual = signed.entries[key];
    if (expected === undefined) {
      issues.push(`${input.relPath}!/${key}: unexpected added asar entry`);
      continue;
    }
    if (actual === undefined) {
      issues.push(`${input.relPath}!/${key}: missing asar entry`);
      continue;
    }
    if (key === "package.json") {
      if (input.stagedPackageJsonRaw === undefined || signed.packageJson === undefined) {
        issues.push(
          `${input.relPath}!/package.json: missing staged or signed package.json content`,
        );
        continue;
      }
      const stagedParsed = JSON.parse(input.stagedPackageJsonRaw) as Record<string, unknown>;
      const signedParsed = JSON.parse(signed.packageJson) as Record<string, unknown>;
      const expectedMerged: Record<string, unknown> = { ...stagedParsed };
      if (input.overrides.t3codeWebAuthn !== undefined) {
        expectedMerged.t3codeWebAuthn = input.overrides.t3codeWebAuthn;
      } else {
        delete expectedMerged.t3codeWebAuthn;
      }
      if (input.overrides.t3codeAppleTeamSigned !== undefined) {
        expectedMerged.t3codeAppleTeamSigned = input.overrides.t3codeAppleTeamSigned;
      } else {
        delete expectedMerged.t3codeAppleTeamSigned;
      }
      if (!stableJsonEqual(expectedMerged, signedParsed)) {
        issues.push(
          `${input.relPath}!/package.json: changed fields outside t3codeWebAuthn/t3codeAppleTeamSigned`,
        );
      }
      continue;
    }
    if (expected.kind !== actual.kind) {
      issues.push(`${input.relPath}!/${key}: kind changed from ${expected.kind} to ${actual.kind}`);
      continue;
    }
    if (expected.kind === "link" && actual.kind === "link") {
      if (expected.link !== actual.link) {
        issues.push(`${input.relPath}!/${key}: symlink target changed`);
      }
    } else if (expected.kind === "file" && actual.kind === "file") {
      if (expected.sha256 !== actual.sha256) {
        issues.push(`${input.relPath}!/${key}: sha256 mismatch`);
      }
    }
  }
  return issues;
}

export const verifySignedAppAgainstManifest = Effect.fn(
  "desktopStageManifest.verifySignedAppAgainstManifest",
)(function* (input: {
  readonly signedAppRootDir: string;
  readonly manifest: UnsignedAppManifest;
  readonly platform: DesktopPlatform;
  readonly allowAppUpdateYml: boolean;
  readonly targetAddedFiles: ReadonlyArray<TargetAddedFile>;
  readonly expectedProvisioningProfileSha256?: string;
  readonly macPackageJsonOverrides?: MacPackageJsonSigningOverrides;
}) {
  const issues = yield* Effect.tryPromise({
    try: async (): Promise<Array<string>> => {
      const items: Array<{
        readonly relPath: string;
        readonly fullPath: string;
        readonly isSymlink: boolean;
      }> = [];
      await walkTree(input.signedAppRootDir, input.signedAppRootDir, items);
      const signedMap = new Map(items.map((item) => [item.relPath, item]));
      const problems: Array<string> = [];
      const allowedTargetAddedPaths: ReadonlyArray<string> =
        ELECTRON_BUILDER_TARGET_ADDED_FILES[input.platform];
      const targetAddedFiles = new Map<string, TargetAddedFile>();
      for (const rule of input.targetAddedFiles) {
        if (allowedTargetAddedPaths.includes(rule.relPath)) {
          targetAddedFiles.set(rule.relPath, rule);
        } else {
          problems.push(`${rule.relPath}: electron-builder adds no such file on ${input.platform}`);
        }
      }

      // 1. Check every file present in the signed app.
      for (const item of items.sort((a, b) => a.relPath.localeCompare(b.relPath))) {
        const expected = input.manifest.files[item.relPath];
        if (expected === undefined) {
          if (isCodeSignaturePath(item.relPath)) continue;
          if (input.allowAppUpdateYml && isAppUpdateYmlPath(item.relPath, input.platform)) {
            continue;
          }
          const targetAdded = targetAddedFiles.get(item.relPath);
          if (targetAdded !== undefined && !item.isSymlink) {
            const issue = await targetAddedFileIssue(targetAdded, item.fullPath);
            if (issue !== undefined) problems.push(issue);
            continue;
          }
          if (
            input.platform === "mac" &&
            input.expectedProvisioningProfileSha256 !== undefined &&
            isEmbeddedProvisioningProfilePath(item.relPath) &&
            !item.isSymlink
          ) {
            const actualProfileHash = await sha256File(item.fullPath);
            if (actualProfileHash !== input.expectedProvisioningProfileSha256) {
              problems.push(`${item.relPath}: provisioning profile sha256 mismatch`);
            }
            continue;
          }
          problems.push(`${item.relPath}: unexpected file added after staging`);
          continue;
        }

        if (item.isSymlink) {
          if (expected.kind !== "symlink") {
            problems.push(`${item.relPath}: changed from file to symlink`);
            continue;
          }
          const actualTarget = await NodeFSP.readlink(item.fullPath);
          if (actualTarget !== expected.target) {
            problems.push(
              `${item.relPath}: symlink target changed (${expected.target} -> ${actualTarget})`,
            );
          }
          continue;
        }

        if (expected.kind !== "file") {
          problems.push(`${item.relPath}: changed from symlink to file`);
          continue;
        }

        const actualHash = await sha256File(item.fullPath);
        if (actualHash === expected.sha256) continue;

        if (isCodeSignaturePath(item.relPath)) continue;

        // Signing rewrites Mach-O and PE executables/libraries in place; require both staged and signed to be the same binary format.
        if (expected.executableFormat !== undefined) {
          const actualFormat = await detectExecutableFormatFromFile(item.fullPath);
          if (actualFormat === expected.executableFormat) continue;
        }

        // On macOS, packageDesktopApp adds t3codeWebAuthn / t3codeAppleTeamSigned to package.json inside app.asar.
        if (
          input.platform === "mac" &&
          isMacAppAsarPath(item.relPath) &&
          input.macPackageJsonOverrides !== undefined &&
          input.manifest.asarFiles?.[item.relPath] !== undefined
        ) {
          const asarIssues = verifyMacAsarOnlyChangedSigningMetadata({
            relPath: item.relPath,
            signedAsarPath: item.fullPath,
            stagedEntries: input.manifest.asarFiles[item.relPath]!,
            stagedPackageJsonRaw: input.manifest.asarPackageJson?.[item.relPath],
            overrides: input.macPackageJsonOverrides,
          });
          problems.push(...asarIssues);
          continue;
        }

        if (input.platform === "mac" && isMacInfoPlistPath(item.relPath)) {
          const appDir = item.relPath.split("/")[0]!;
          problems.push(
            ...verifyMacInfoPlistOnlyChangedSigningMetadata({
              relPath: item.relPath,
              stagedRaw: input.manifest.macInfoPlist?.[item.relPath],
              signedPath: item.fullPath,
              signedAsarPath: NodePath.join(
                input.signedAppRootDir,
                appDir,
                "Contents/Resources/app.asar",
              ),
              allowTeamId: input.expectedProvisioningProfileSha256 !== undefined,
            }),
          );
          continue;
        }

        problems.push(
          `${item.relPath}: sha256 mismatch (staged ${expected.sha256}, signed ${actualHash})`,
        );
      }

      // 2. Check no staged file disappeared (except _CodeSignature entries that codesign may replace).
      for (const relPath of Object.keys(input.manifest.files).sort()) {
        if (!signedMap.has(relPath) && !isCodeSignaturePath(relPath)) {
          problems.push(`${relPath}: missing from signed app`);
        }
      }

      return problems;
    },
    catch: (cause) =>
      new UnsignedAppManifestError({
        detail: `Failed to verify signed app at ${input.signedAppRootDir}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

  if (issues.length > 0) {
    return yield* new SignedAppDigestMismatchError({
      signedAppRootDir: input.signedAppRootDir,
      issues,
    });
  }
});

const TargetAddedFilesBuildConfig = Schema.Struct({
  productName: Schema.String,
  publish: Schema.NullOr(Schema.Unknown),
  toolsets: Schema.optional(Schema.Struct({ nsis: Schema.optional(Schema.String) })),
  nsis: Schema.optional(
    Schema.Struct({
      packElevateHelper: Schema.optional(Schema.Boolean),
      perMachine: Schema.optional(Schema.Boolean),
      customNsisBinary: Schema.optional(Schema.Unknown),
    }),
  ),
  win: Schema.optional(Schema.Struct({ target: Schema.Array(Schema.String) })),
  // Kept whole: FpmTarget offers every linux option to its templates.
  linux: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({ target: Schema.Array(Schema.String), executableName: Schema.String }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
});
const decodeTargetAddedFilesBuildConfig = Schema.decodeUnknownEffect(TargetAddedFilesBuildConfig);

// app-builder-lib's FpmTarget.supportsAutoUpdate: these targets write resources/package-type.
const AUTO_UPDATE_FPM_TARGETS = new Set(["deb", "rpm", "pacman"]);
const FPM_TARGETS = new Set([...AUTO_UPDATE_FPM_TARGETS, "apk", "freebsd", "p5p", "sh"]);

/** app-builder-lib's FpmTarget writeConfigFile substitution, which throws on an unknown macro. */
function renderFpmTemplate(template: string, options: Record<string, unknown>): string {
  const replace = (name: string) => {
    if (!(name in options)) throw new Error(`Macro ${name} is not defined`);
    return String(options[name]);
  };
  return template
    .replace(/\${([a-zA-Z]+)}/g, (_match, name: string) => replace(name))
    .replace(/<%=([a-zA-Z]+)%>/g, (_match, name: string) => replace(name.trim()));
}

/**
 * The resources the package phase's electron-builder targets will add, derived from the installed
 * app-builder-lib (the same functions and templates electron-builder runs) and the build config.
 */
export const resolveElectronBuilderTargetAddedFiles = Effect.fn(
  "desktopStageManifest.resolveElectronBuilderTargetAddedFiles",
)(function* (input: { readonly platform: DesktopPlatform; readonly buildConfig: unknown }) {
  const config = yield* decodeTargetAddedFilesBuildConfig(input.buildConfig).pipe(
    Effect.mapError(
      (cause) =>
        new UnsignedAppManifestError({
          detail: `Unreadable electron-builder config for target-added files: ${String(cause)}`,
        }),
    ),
  );
  return yield* Effect.tryPromise({
    try: async (): Promise<ReadonlyArray<TargetAddedFile>> => {
      const files: Array<TargetAddedFile> = [];
      const appBuilderPackageJson = NodeModule.createRequire(import.meta.url).resolve(
        "app-builder-lib/package.json",
      );
      // Mirrors CopyElevateHelper.resolve in app-builder-lib's nsisUtil.js.
      if (
        input.platform === "win" &&
        config.win?.target.some((target) => target === "nsis" || target === "nsis-web") &&
        (config.nsis?.packElevateHelper !== false || config.nsis?.perMachine === true)
      ) {
        // Loaded at runtime so bundlers do not pull app-builder-lib into the release's verify bundle.
        const { getNsisElevatePath } = NodeModule.createRequire(appBuilderPackageJson)(
          "./out/toolsets/windows.js",
        ) as typeof import("app-builder-lib/out/toolsets/windows.js");
        files.push({
          relPath: "resources/elevate.exe",
          kind: "signed-copy-of-pe",
          sourcePath: await getNsisElevatePath(
            config.toolsets?.nsis as Parameters<typeof getNsisElevatePath>[0],
            config.nsis?.customNsisBinary as Parameters<typeof getNsisElevatePath>[1],
          ),
        });
      }
      const linux = input.platform === "linux" ? config.linux : undefined;
      const fpmTargets = linux?.target.filter((target) => FPM_TARGETS.has(target)) ?? [];
      if (linux !== undefined && fpmTargets.length > 0) {
        const autoUpdateTargets = fpmTargets.filter((target) =>
          AUTO_UPDATE_FPM_TARGETS.has(target),
        );
        if (autoUpdateTargets.length > 1) {
          throw new Error(
            `Linux targets ${autoUpdateTargets.join(", ")} each write resources/package-type; the signed app cannot be checked for which one wins.`,
          );
        }
        if (config.publish !== null && autoUpdateTargets[0] !== undefined) {
          files.push({
            relPath: "resources/package-type",
            kind: "exact",
            content: Buffer.from(autoUpdateTargets[0], "utf8"),
          });
        }
        const { sanitizeFileName } = NodeModule.createRequire(appBuilderPackageJson)(
          "builder-util/out/filename",
        ) as { readonly sanitizeFileName: (name: string) => string };
        const template = await NodeFSP.readFile(
          NodePath.join(
            NodePath.dirname(appBuilderPackageJson),
            "templates/linux/apparmor-profile.tpl",
          ),
          "utf8",
        );
        const executable = sanitizeFileName(linux.executableName);
        files.push({
          relPath: "resources/apparmor-profile",
          kind: "exact",
          content: Buffer.from(
            renderFpmTemplate(template, {
              executable,
              sanitizedProductName: sanitizeFileName(config.productName),
              productFilename: executable,
              ...linux,
            }),
            "utf8",
          ),
        });
      }
      return files;
    },
    catch: (cause) =>
      new UnsignedAppManifestError({
        detail: `Failed to resolve electron-builder target-added files: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
});
