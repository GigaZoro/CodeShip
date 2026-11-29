// @effect-diagnostics nodeBuiltinImport:off - Tests file digests, asar inspection, and afterPack cache copying on real temp files.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Asar from "@electron/asar";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  captureUnsignedAppManifest,
  detectExecutableFormat,
  readUnsignedAppManifest,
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

          const appResources = NodePath.join(unsignedDir, "T3.CodeShip.app/Contents/Resources");
          const appMacOS = NodePath.join(unsignedDir, "T3.CodeShip.app/Contents/MacOS");
          NodeFS.mkdirSync(appResources, { recursive: true });
          NodeFS.mkdirSync(appMacOS, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(appMacOS, "T3.CodeShip"), makeMachO("unsigned"));
          NodeFS.writeFileSync(NodePath.join(appResources, "readme.txt"), "unchanged");
          yield* Effect.promise(() =>
            Asar.createPackage(asarSrc, NodePath.join(appResources, "app.asar")),
          );

          const manifest = yield* captureUnsignedAppManifest(unsignedDir);
          const manifestPath = NodePath.join(root, "unsigned-app-manifest.json");
          yield* writeUnsignedAppManifest(manifestPath, manifest);
          const reloaded = yield* readUnsignedAppManifest(manifestPath);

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
            Asar.createPackage(
              signedAsarSrc,
              NodePath.join(signedDir, "T3.CodeShip.app/Contents/Resources/app.asar"),
            ),
          );

          const profileSha = yield* Effect.promise(() => sha256File(profilePath));
          yield* verifySignedAppAgainstManifest({
            signedAppRootDir: signedDir,
            manifest: reloaded,
            platform: "mac",
            allowAppUpdateYml: true,
            expectedProvisioningProfileSha256: profileSha,
            macPackageJsonOverrides: {
              t3codeAppleTeamSigned: true,
              t3codeWebAuthn: { browserPasskeys: true },
            },
          });

          // Tampering with JS inside app.asar must fail.
          NodeFS.writeFileSync(
            NodePath.join(signedAsarSrc, "apps/server/dist/bin.mjs"),
            "console.log(2);\n",
          );
          yield* Effect.promise(() =>
            Asar.createPackage(
              signedAsarSrc,
              NodePath.join(signedDir, "T3.CodeShip.app/Contents/Resources/app.asar"),
            ),
          );
          const tamperedAsar = yield* Effect.flip(
            verifySignedAppAgainstManifest({
              signedAppRootDir: signedDir,
              manifest: reloaded,
              platform: "mac",
              allowAppUpdateYml: true,
              expectedProvisioningProfileSha256: profileSha,
              macPackageJsonOverrides: {
                t3codeAppleTeamSigned: true,
                t3codeWebAuthn: { browserPasskeys: true },
              },
            }),
          );
          assert.equal(tamperedAsar._tag, "SignedAppDigestMismatchError");
          assert.include(tamperedAsar.message, "apps/server/dist/bin.mjs");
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

          // Legitimate PE signature rewrite passes.
          NodeFS.writeFileSync(
            NodePath.join(signedDir, "T3.CodeShip.exe"),
            makePe("signed-authenticode"),
          );
          yield* verifySignedAppAgainstManifest({
            signedAppRootDir: signedDir,
            manifest,
            platform: "win",
            allowAppUpdateYml: false,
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
