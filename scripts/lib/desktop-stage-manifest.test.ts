// @effect-diagnostics nodeBuiltinImport:off - Tests file digests, asar inspection, and afterPack cache copying on real temp files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Asar from "@electron/asar";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import Plist from "plist";

import {
  captureUnsignedAppManifest,
  detectExecutableFormat,
  ELECTRON_BUILDER_TARGET_ADDED_FILES,
  readUnsignedAppManifest,
  resolveElectronBuilderTargetAddedFiles,
  sha256File,
  verifySignedAppAgainstManifest,
  writeUnsignedAppManifest,
} from "./desktop-stage-manifest.ts";

const makeMachO = (tail: string) =>
  Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]), Buffer.from(tail)]);

const makePe = (tail: string) => {
  const buf = Buffer.alloc(0x80 + tail.length);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  buf.writeUInt32LE(0x40, 0x3c);
  buf.write("PE\0\0", 0x40, "binary");
  buf.write(tail, 0x80, "utf8");
  return buf;
};

const PE_OPTIONAL_HEADER = 0x58;
// Optional header size and data directory offset for PE32 (elevate.exe is one) and PE32+.
const PE_LAYOUT = {
  pe32: { magic: 0x10b, optionalHeaderSize: 224, dataDirectories: 96 },
  "pe32+": { magic: 0x20b, optionalHeaderSize: 240, dataDirectories: 112 },
} as const;

// A PE image: header, optional header with 16 data directories, then `code`.
const makeSignablePe = (code: string, format: keyof typeof PE_LAYOUT = "pe32+") => {
  const layout = PE_LAYOUT[format];
  const buf = Buffer.alloc(PE_OPTIONAL_HEADER + layout.optionalHeaderSize + code.length);
  buf.write("MZ", 0, "binary");
  buf.writeUInt32LE(0x40, 0x3c);
  buf.write("PE\0\0", 0x40, "binary");
  buf.writeUInt16LE(layout.optionalHeaderSize, 0x54);
  buf.writeUInt16LE(layout.magic, PE_OPTIONAL_HEADER);
  buf.writeUInt32LE(16, PE_OPTIONAL_HEADER + layout.dataDirectories - 4);
  buf.write(code, PE_OPTIONAL_HEADER + layout.optionalHeaderSize, "utf8");
  return buf;
};

// What Authenticode signing changes: CheckSum, the security directory, and an 8-aligned
// WIN_CERTIFICATE (revision 2.0, PKCS#7) table at the end.
const signPe = (pe: Buffer, certificate: string) => {
  const magic = pe.readUInt16LE(PE_OPTIONAL_HEADER);
  const layout = magic === PE_LAYOUT.pe32.magic ? PE_LAYOUT.pe32 : PE_LAYOUT["pe32+"];
  const securityDirectory = PE_OPTIONAL_HEADER + layout.dataDirectories + 4 * 8;
  const padded = Buffer.concat([pe, Buffer.alloc((8 - (pe.length % 8)) % 8)]);
  const header = Buffer.alloc(8);
  header.writeUInt32LE(8 + certificate.length, 0);
  header.writeUInt16LE(0x0200, 4);
  header.writeUInt16LE(0x0002, 6);
  const entry = Buffer.concat([header, Buffer.from(certificate)]);
  const table = Buffer.concat([entry, Buffer.alloc((8 - (entry.length % 8)) % 8)]);
  const signed = Buffer.concat([padded, table]);
  signed.writeUInt32LE(0x1234_5678, PE_OPTIONAL_HEADER + 64);
  signed.writeUInt32LE(padded.length, securityDirectory);
  signed.writeUInt32LE(table.length, securityDirectory + 4);
  return signed;
};

const infoPlistFor = (asarPath: string, extra: Record<string, string> = {}) =>
  Plist.build({
    CFBundleIdentifier: "com.t3tools.t3code",
    ElectronAsarIntegrity: {
      "Resources/app.asar": {
        algorithm: "SHA256",
        hash: NodeCrypto.createHash("sha256")
          .update(Asar.getRawHeader(asarPath).headerString)
          .digest("hex"),
      },
    },
    ...extra,
  });

describe("desktop-stage-manifest", () => {
  it("detects Mach-O and PE headers while rejecting plain data and Java class files", () => {
    assert.equal(detectExecutableFormat(makeMachO("arm64")), "macho");
    assert.equal(detectExecutableFormat(makePe("win64")), "pe");
    // Universal Mach-O (0xcafebabe + nfat_arch=2) vs Java class (0xcafebabe + version 0x0000003d = 61).
    assert.equal(
      detectExecutableFormat(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02])),
      "macho",
    );
    assert.isUndefined(
      detectExecutableFormat(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d])),
    );
    assert.isUndefined(detectExecutableFormat(Buffer.from("plain text file")));
  });

  it.effect(
    "accepts Mach-O/PE signing rewrites, _CodeSignature, app-update.yml, provisioning profile, and macOS package.json signing fields",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stage-manifest-"));
        try {
          const unsignedDir = NodePath.join(root, "unsigned");
          const signedDir = NodePath.join(root, "signed");
          const asarSrc = NodePath.join(root, "asar-src");
          const signedAsarSrc = NodePath.join(root, "signed-asar-src");

          NodeFS.mkdirSync(NodePath.join(asarSrc, "apps/server/dist"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(asarSrc, "package.json"),
            JSON.stringify({ name: "t3code", version: "1.0.0" }),
          );
          NodeFS.writeFileSync(
            NodePath.join(asarSrc, "apps/server/dist/bin.mjs"),
            "console.log(1);\n",
          );
          NodeFS.mkdirSync(NodePath.join(asarSrc, "node_modules/native"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(asarSrc, "node_modules/native/addon.node"),
            makeMachO("unsigned-addon"),
          );

          const appResources = NodePath.join(unsignedDir, "T3.CodeShip.app/Contents/Resources");
          const appMacOS = NodePath.join(unsignedDir, "T3.CodeShip.app/Contents/MacOS");
          NodeFS.mkdirSync(appResources, { recursive: true });
          NodeFS.mkdirSync(appMacOS, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(appMacOS, "T3.CodeShip"), makeMachO("unsigned"));
          NodeFS.writeFileSync(NodePath.join(appResources, "readme.txt"), "unchanged");
          yield* Effect.promise(() =>
            Asar.createPackageWithOptions(asarSrc, NodePath.join(appResources, "app.asar"), {
              unpack: "*.node",
            }),
          );
          NodeFS.writeFileSync(
            NodePath.join(unsignedDir, "T3.CodeShip.app/Contents/Info.plist"),
            infoPlistFor(NodePath.join(appResources, "app.asar")),
          );

          const manifest = yield* captureUnsignedAppManifest(unsignedDir);
          const manifestPath = NodePath.join(root, "unsigned-app-manifest.json");
          yield* writeUnsignedAppManifest(manifestPath, manifest);
          const reloaded = yield* readUnsignedAppManifest(manifestPath);

          const brokenStage = NodePath.join(root, "broken-stage");
          NodeFS.cpSync(unsignedDir, brokenStage, { recursive: true });
          NodeFS.rmSync(
            NodePath.join(
              brokenStage,
              "T3.CodeShip.app/Contents/Resources/app.asar.unpacked/node_modules/native/addon.node",
            ),
          );
          const brokenCapture = yield* Effect.flip(captureUnsignedAppManifest(brokenStage));
          assert.include(brokenCapture.message, "addon.node is unpacked but missing");

          // Copy unsigned -> signed and apply legitimate signing mutations.
          NodeFS.cpSync(unsignedDir, signedDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(signedDir, "T3.CodeShip.app/Contents/MacOS/T3.CodeShip"),
            makeMachO("signed-with-developer-id"),
          );
          NodeFS.mkdirSync(NodePath.join(signedDir, "T3.CodeShip.app/Contents/_CodeSignature"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(signedDir, "T3.CodeShip.app/Contents/_CodeSignature/CodeResources"),
            "<plist/>",
          );
          NodeFS.writeFileSync(
            NodePath.join(signedDir, "T3.CodeShip.app/Contents/Resources/app-update.yml"),
            "provider: github\n",
          );
          const profileBytes = Buffer.from("provision-profile-payload");
          const profilePath = NodePath.join(root, "profile.provisionprofile");
          NodeFS.writeFileSync(profilePath, profileBytes);
          NodeFS.writeFileSync(
            NodePath.join(signedDir, "T3.CodeShip.app/Contents/embedded.provisionprofile"),
            profileBytes,
          );

          NodeFS.cpSync(asarSrc, signedAsarSrc, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(signedAsarSrc, "package.json"),
            JSON.stringify({
              name: "t3code",
              version: "1.0.0",
              t3codeAppleTeamSigned: true,
              t3codeWebAuthn: { browserPasskeys: true },
            }),
          );
          yield* Effect.promise(() =>
            Asar.createPackageWithOptions(
              signedAsarSrc,
              NodePath.join(signedDir, "T3.CodeShip.app/Contents/Resources/app.asar"),
              { unpack: "*.node" },
            ),
          );
          // codesign rewrites unpacked native modules in place, after app.asar is packed.
          const signedAddon = NodePath.join(
            signedDir,
            "T3.CodeShip.app/Contents/Resources/app.asar.unpacked/node_modules/native/addon.node",
          );
          NodeFS.writeFileSync(signedAddon, makeMachO("signed-addon"));
          // Editing package.json changes the asar header, so electron-builder rewrites its hash in Info.plist.
          const signedInfoPlist = NodePath.join(signedDir, "T3.CodeShip.app/Contents/Info.plist");
          const signedAsar = NodePath.join(
            signedDir,
            "T3.CodeShip.app/Contents/Resources/app.asar",
          );
          NodeFS.writeFileSync(
            signedInfoPlist,
            infoPlistFor(signedAsar, { ElectronTeamID: "TEAMID1234" }),
          );

          const profileSha = yield* Effect.promise(() => sha256File(profilePath));
          yield* verifySignedAppAgainstManifest({
            signedAppRootDir: signedDir,
            manifest: reloaded,
            platform: "mac",
            allowAppUpdateYml: true,
            targetAddedFiles: [],
            expectedProvisioningProfileSha256: profileSha,
            macPackageJsonOverrides: {
              t3codeAppleTeamSigned: true,
              t3codeWebAuthn: { browserPasskeys: true },
            },
          });

          // Tampering with JS inside app.asar, packing an unpacked module, or replacing an
          // unpacked module with a non-executable must fail.
          NodeFS.writeFileSync(
            NodePath.join(signedAsarSrc, "apps/server/dist/bin.mjs"),
            "console.log('tampered');\n",
          );
          yield* Effect.promise(() =>
            Asar.createPackage(
              signedAsarSrc,
              NodePath.join(signedDir, "T3.CodeShip.app/Contents/Resources/app.asar"),
            ),
          );
          NodeFS.writeFileSync(signedAddon, "not a binary");
          NodeFS.writeFileSync(
            signedInfoPlist,
            infoPlistFor(signedAsar, { CFBundleIdentifier: "com.evil.app" }),
          );
          const tamperedAsar = yield* Effect.flip(
            verifySignedAppAgainstManifest({
              signedAppRootDir: signedDir,
              manifest: reloaded,
              platform: "mac",
              allowAppUpdateYml: true,
              targetAddedFiles: [],
              expectedProvisioningProfileSha256: profileSha,
              macPackageJsonOverrides: {
                t3codeAppleTeamSigned: true,
                t3codeWebAuthn: { browserPasskeys: true },
              },
            }),
          );
          assert.equal(tamperedAsar._tag, "SignedAppDigestMismatchError");
          assert.include(tamperedAsar.message, "apps/server/dist/bin.mjs");
          assert.include(tamperedAsar.message, "Info.plist: changed keys other than");
          assert.include(tamperedAsar.message, "addon.node: kind changed from unpacked to file");
          assert.include(tamperedAsar.message, "addon.node: sha256 mismatch");
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects non-binary modification, replacing non-binary with PE, unexpected added files, and missing files",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stage-manifest-win-"));
        try {
          const unsignedDir = NodePath.join(root, "unsigned");
          const signedDir = NodePath.join(root, "signed");
          NodeFS.mkdirSync(NodePath.join(unsignedDir, "resources"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(unsignedDir, "T3.CodeShip.exe"), makePe("unsigned"));
          NodeFS.writeFileSync(NodePath.join(unsignedDir, "resources/data.txt"), "hello");
          NodeFS.writeFileSync(NodePath.join(unsignedDir, "resources/keep.txt"), "keep");

          const manifest = yield* captureUnsignedAppManifest(unsignedDir);
          NodeFS.cpSync(unsignedDir, signedDir, { recursive: true });

          // A legitimate PE signature rewrite passes.
          NodeFS.writeFileSync(
            NodePath.join(signedDir, "T3.CodeShip.exe"),
            makePe("signed-authenticode"),
          );
          yield* verifySignedAppAgainstManifest({
            signedAppRootDir: signedDir,
            manifest,
            platform: "win",
            allowAppUpdateYml: false,
            targetAddedFiles: [],
          });

          // Swapping a non-binary file for a PE binary, adding an extra file, and deleting a staged file all fail.
          NodeFS.writeFileSync(NodePath.join(signedDir, "resources/data.txt"), makePe("sneaky"));
          NodeFS.writeFileSync(NodePath.join(signedDir, "resources/extra.js"), "evil");
          NodeFS.rmSync(NodePath.join(signedDir, "resources/keep.txt"));

          const error = yield* Effect.flip(
            verifySignedAppAgainstManifest({
              signedAppRootDir: signedDir,
              manifest,
              platform: "win",
              allowAppUpdateYml: false,
              targetAddedFiles: [],
            }),
          );
          assert.equal(error._tag, "SignedAppDigestMismatchError");
          assert.include(error.message, "resources/data.txt");
          assert.include(error.message, "resources/extra.js");
          assert.include(error.message, "resources/keep.txt");
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "accepts only each platform's electron-builder target-added files, with the content electron-builder writes",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stage-target-added-"));
        try {
          const elevateSource = NodePath.join(root, "nsis/elevate.exe");
          NodeFS.mkdirSync(NodePath.dirname(elevateSource), { recursive: true });
          NodeFS.writeFileSync(elevateSource, makeSignablePe("elevate helper", "pe32"));
          const elevatePlus = NodePath.join(root, "nsis/elevate64.exe");
          NodeFS.writeFileSync(elevatePlus, makeSignablePe("elevate helper"));
          const packageType = {
            relPath: "resources/package-type",
            kind: "exact",
            content: Buffer.from("deb"),
          } as const;
          const linuxResources = [
            packageType,
            {
              relPath: "resources/apparmor-profile",
              kind: "exact",
              content: Buffer.from("profile t3code"),
            },
          ] as const;
          const winResources = [
            {
              relPath: "resources/elevate.exe",
              kind: "signed-copy-of-pe",
              sourcePath: elevateSource,
            },
          ] as const;
          const winPlusResources = [
            {
              relPath: "resources/elevate.exe",
              kind: "signed-copy-of-pe",
              sourcePath: elevatePlus,
            },
          ] as const;
          const symlinkTarget = NodePath.join(root, "deb.txt");
          NodeFS.writeFileSync(symlinkTarget, "deb");

          const verify = Effect.fn(function* (input: {
            readonly platform: "win" | "linux";
            readonly added: Record<string, Buffer | string | { readonly symlinkTo: string }>;
            readonly targetAddedFiles: Parameters<
              typeof verifySignedAppAgainstManifest
            >[0]["targetAddedFiles"];
          }) {
            const appDir = NodeFS.mkdtempSync(NodePath.join(root, `${input.platform}-unpacked-`));
            NodeFS.mkdirSync(NodePath.join(appDir, "resources"));
            NodeFS.writeFileSync(NodePath.join(appDir, "resources/keep.txt"), "keep");
            const manifest = yield* captureUnsignedAppManifest(appDir);
            for (const [relPath, content] of Object.entries(input.added)) {
              const filePath = NodePath.join(appDir, relPath);
              if (typeof content === "object" && "symlinkTo" in content) {
                NodeFS.symlinkSync(content.symlinkTo, filePath);
              } else {
                NodeFS.writeFileSync(filePath, content);
              }
            }
            return yield* verifySignedAppAgainstManifest({
              signedAppRootDir: appDir,
              manifest,
              platform: input.platform,
              allowAppUpdateYml: false,
              targetAddedFiles: input.targetAddedFiles,
            }).pipe(
              Effect.as<ReadonlyArray<string>>([]),
              Effect.catchTags({
                SignedAppDigestMismatchError: (error) => Effect.succeed(error.issues),
              }),
            );
          });

          const linuxFiles = {
            "resources/package-type": "deb",
            "resources/apparmor-profile": "profile t3code",
          };
          const pass = [
            { platform: "linux", added: linuxFiles, targetAddedFiles: linuxResources },
            {
              platform: "win",
              added: {
                "resources/elevate.exe": signPe(makeSignablePe("elevate helper", "pe32"), "cert"),
              },
              targetAddedFiles: winResources,
            },
            {
              platform: "win",
              added: { "resources/elevate.exe": signPe(makeSignablePe("elevate helper"), "cert") },
              targetAddedFiles: winPlusResources,
            },
            // Unsigned builds copy the helper unchanged.
            {
              platform: "win",
              added: { "resources/elevate.exe": makeSignablePe("elevate helper", "pe32") },
              targetAddedFiles: winResources,
            },
          ] as const;
          for (const input of pass) {
            assert.deepEqual(yield* verify(input), [], input.platform);
          }

          const fail = [
            {
              platform: "linux",
              added: { ...linuxFiles, "resources/package-type": "rpm" },
              targetAddedFiles: linuxResources,
              issue: "resources/package-type: content differs from what electron-builder generates",
            },
            {
              platform: "linux",
              added: {
                ...linuxFiles,
                "resources/apparmor-profile": "profile t3code flags=(unconfined)",
              },
              targetAddedFiles: linuxResources,
              issue:
                "resources/apparmor-profile: content differs from what electron-builder generates",
            },
            {
              platform: "win",
              added: {
                "resources/elevate.exe": signPe(makeSignablePe("evil helper!!", "pe32"), "cert"),
              },
              targetAddedFiles: winResources,
              issue: `resources/elevate.exe: not a signed copy of electron-builder's ${elevateSource}`,
            },
            {
              platform: "win",
              added: { "resources/elevate.exe": signPe(makeSignablePe("evil helper!!"), "cert") },
              targetAddedFiles: winPlusResources,
              issue: `resources/elevate.exe: not a signed copy of electron-builder's ${elevatePlus}`,
            },
            // Bytes in the certificate table slot that are not a PKCS#7 WIN_CERTIFICATE.
            {
              platform: "win",
              added: {
                "resources/elevate.exe": (() => {
                  const signed = signPe(makeSignablePe("elevate helper", "pe32"), "payload");
                  signed.writeUInt16LE(0, signed.readUInt32LE(PE_OPTIONAL_HEADER + 96 + 32) + 4);
                  return signed;
                })(),
              },
              targetAddedFiles: winResources,
              issue: `resources/elevate.exe: not a signed copy of electron-builder's ${elevateSource}`,
            },
            // A WIN_CERTIFICATE whose length does not even cover its own 8-byte header.
            {
              platform: "win",
              added: {
                "resources/elevate.exe": (() => {
                  const signed = signPe(makeSignablePe("elevate helper", "pe32"), "payload");
                  signed.writeUInt32LE(0, signed.readUInt32LE(PE_OPTIONAL_HEADER + 96 + 32));
                  return signed;
                })(),
              },
              targetAddedFiles: winResources,
              issue: `resources/elevate.exe: not a signed copy of electron-builder's ${elevateSource}`,
            },
            {
              platform: "linux",
              added: { ...linuxFiles, "resources/package-type": { symlinkTo: symlinkTarget } },
              targetAddedFiles: linuxResources,
              issue: "resources/package-type: unexpected file added after staging",
            },
            {
              platform: "win",
              added: { "resources/elevate.exe": "not a PE" },
              targetAddedFiles: winResources,
              issue: `resources/elevate.exe: not a signed copy of electron-builder's ${elevateSource}`,
            },
            // The same path on the other platform is not a target-added file, even when expected.
            {
              platform: "linux",
              added: { "resources/elevate.exe": makeSignablePe("elevate helper", "pe32") },
              targetAddedFiles: winResources,
              issue: "resources/elevate.exe: electron-builder adds no such file on linux",
            },
            {
              platform: "win",
              added: { "resources/package-type": "deb" },
              targetAddedFiles: [packageType],
              issue: "resources/package-type: unexpected file added after staging",
            },
            // Without an expectation, a target-added path is as unexpected as any other added file.
            {
              platform: "linux",
              added: linuxFiles,
              targetAddedFiles: [],
              issue: "resources/package-type: unexpected file added after staging",
            },
            {
              platform: "linux",
              added: { ...linuxFiles, "resources/extra.js": "evil" },
              targetAddedFiles: linuxResources,
              issue: "resources/extra.js: unexpected file added after staging",
            },
          ] as const;
          for (const { issue, ...input } of fail) {
            assert.include(yield* verify(input), issue);
          }
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Runs whenever app-builder-lib changes, so a target that writes a new resource into the unpacked
  // app fails here instead of in the release's signing job. It reads the source, so it only sees
  // literal names joined onto a resources directory; AB#8482 tracks a check on a real layout.
  it("covers every resource the installed app-builder-lib targets write into the unpacked app", () => {
    const appBuilderRoot = NodePath.dirname(
      NodeModule.createRequire(import.meta.url).resolve("app-builder-lib/package.json"),
    );
    const written = new Set<string>();
    const resourceWrite =
      /path\.(?:join|resolve)\(\s*(?:(?<![\w$])resources?Dir|[\w.]*getResourcesDir\([^)]*\)|appOutDir,\s*"resources")\s*,\s*"([^"]+)"/g;
    for (const folder of ["out/targets", "out/publish"]) {
      for (const file of NodeFS.readdirSync(NodePath.join(appBuilderRoot, folder), {
        recursive: true,
        encoding: "utf8",
      })) {
        if (!file.endsWith(".js")) continue;
        const source = NodeFS.readFileSync(NodePath.join(appBuilderRoot, folder, file), "utf8");
        for (const [, name] of source.matchAll(resourceWrite)) written.add(`resources/${name}`);
      }
    }
    const covered = new Set<string>([
      "resources/app-update.yml",
      ...Object.values(ELECTRON_BUILDER_TARGET_ADDED_FILES).flat(),
    ]);
    assert.deepEqual([...written].sort(), [...covered].sort());
  });

  it("uses the app-builder-lib that apps/desktop's electron-builder packages with", () => {
    const own = NodeModule.createRequire(import.meta.url)("app-builder-lib/package.json") as {
      readonly version: string;
    };
    const desktopRequire = NodeModule.createRequire(
      NodeModule.createRequire(
        NodePath.join(import.meta.dirname, "../../apps/desktop/package.json"),
      ).resolve("electron-builder/package.json"),
    );
    const packaging = desktopRequire("app-builder-lib/package.json") as {
      readonly version: string;
    };
    assert.equal(own.version, packaging.version);
  });

  it.effect("renders the Linux target-added files from the installed app-builder-lib", () =>
    Effect.gen(function* () {
      const files = yield* resolveElectronBuilderTargetAddedFiles({
        platform: "linux",
        buildConfig: {
          productName: "T3.CodeShip",
          publish: [{ provider: "github", owner: "o", repo: "r" }],
          linux: { target: ["AppImage", "deb"], executableName: "t3code", category: "Development" },
        },
      });
      assert.deepEqual(files.map((file) => file.relPath).sort(), [
        "resources/apparmor-profile",
        "resources/package-type",
      ]);
      const text = (relPath: string) => {
        const file = files.find((candidate) => candidate.relPath === relPath);
        return file?.kind === "exact" ? Buffer.from(file.content).toString("utf8") : "";
      };
      assert.equal(text("resources/package-type"), "deb");
      assert.include(
        text("resources/apparmor-profile"),
        'profile "t3code" "/opt/T3.CodeShip/t3code"',
      );
      assert.notMatch(text("resources/apparmor-profile"), /\$\{|<%=/);

      // No publish feed: no package-type. AppImage alone: no AppArmor profile either.
      const unpublished = yield* resolveElectronBuilderTargetAddedFiles({
        platform: "linux",
        buildConfig: {
          productName: "T3.CodeShip",
          publish: null,
          linux: { target: ["AppImage"], executableName: "t3code" },
        },
      });
      assert.deepEqual(unpublished, []);
    }),
  );

  it("afterPack copies the prebuilt server compile cache from stage without starting packaged Electron", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-afterpack-prebuilt-"));
    const previous = process.env.T3CODE_PREBUILT_SERVER_COMPILE_CACHE_DIR;
    try {
      const prebuilt = NodePath.join(root, "prebuilt-cache");
      NodeFS.mkdirSync(prebuilt, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(prebuilt, "manifest.json"), JSON.stringify({ format: 1 }));
      NodeFS.writeFileSync(NodePath.join(prebuilt, "deadbeef"), "bytecode");

      const appOutDir = NodePath.join(root, "dist/mac-arm64");
      const resources = NodePath.join(appOutDir, "T3.CodeShip.app/Contents/Resources");
      const macos = NodePath.join(appOutDir, "T3.CodeShip.app/Contents/MacOS");
      NodeFS.mkdirSync(resources, { recursive: true });
      NodeFS.mkdirSync(macos, { recursive: true });
      // A canary script in place of the packaged Electron executable: if afterPack spawns it, the test fails.
      const marker = NodePath.join(root, "spawned");
      const canary = NodePath.join(macos, "T3.CodeShip");
      NodeFS.writeFileSync(canary, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });

      const require = NodeModule.createRequire(import.meta.url);
      const afterPack = require("../prepare-server-compile-cache.cjs") as (ctx: {
        readonly appOutDir: string;
        readonly electronPlatformName: string;
        readonly arch: number;
        readonly packager: { readonly appInfo: { readonly productFilename: string } };
      }) => Promise<void>;

      process.env.T3CODE_PREBUILT_SERVER_COMPILE_CACHE_DIR = prebuilt;
      await afterPack({
        appOutDir,
        electronPlatformName: "darwin",
        arch: 3,
        packager: { appInfo: { productFilename: "T3.CodeShip" } },
      });

      assert.isFalse(NodeFS.existsSync(marker), "afterPack must not execute packaged Electron");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(resources, "server-compile-cache/deadbeef"), "utf8"),
        "bytecode",
      );

      // Missing prebuilt dir also skips cleanly without starting packaged Electron.
      process.env.T3CODE_PREBUILT_SERVER_COMPILE_CACHE_DIR = NodePath.join(root, "nonexistent");
      await afterPack({
        appOutDir,
        electronPlatformName: "darwin",
        arch: 3,
        packager: { appInfo: { productFilename: "T3.CodeShip" } },
      });
      assert.isFalse(NodeFS.existsSync(marker));
    } finally {
      if (previous === undefined) delete process.env.T3CODE_PREBUILT_SERVER_COMPILE_CACHE_DIR;
      else process.env.T3CODE_PREBUILT_SERVER_COMPILE_CACHE_DIR = previous;
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
