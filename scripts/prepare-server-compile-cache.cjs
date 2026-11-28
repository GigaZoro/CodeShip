/* oxlint-disable t3code/no-global-process-runtime -- Packaging must compare the build host with the executable target. */
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { packagedProbeEnv } = require("./lib/child-env.ts");

// afterPack runs before signing and installer creation, against the final ASAR layout.
module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {
  // Linux packaging and relocated AppImage cache reuse still need native validation.
  if (electronPlatformName !== "darwin" && electronPlatformName !== "win32") {
    console.log(`[server-compile-cache] Skipping unsupported target ${electronPlatformName}`);
    return;
  }
  const product = packager.appInfo.productFilename;
  const resources =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "Resources")
      : path.join(appOutDir, "resources");

  // In a split signing job, never run the packaged Electron executable while signing credentials
  // are loaded. Copy the portable bytecode cache produced in the unsigned stage job instead.
  const prebuiltDir = process.env.T3CODE_PREBUILT_SERVER_COMPILE_CACHE_DIR;
  if (prebuiltDir) {
    if (fs.existsSync(prebuiltDir)) {
      const targetDir = path.join(resources, "server-compile-cache");
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.cpSync(prebuiltDir, targetDir, { recursive: true });
      console.log("[server-compile-cache] Copied prebuilt server bytecode cache from stage");
    } else {
      console.log(
        "[server-compile-cache] No prebuilt server bytecode cache from stage; skipping without starting packaged Electron",
      );
    }
    return;
  }
  const targetArch = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
  if (electronPlatformName !== process.platform || targetArch !== process.arch) {
    console.log(
      `[server-compile-cache] Skipping unexecutable target ${electronPlatformName}/${targetArch}`,
    );
    return;
  }
  const executable =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "MacOS", product)
      : path.join(
          appOutDir,
          electronPlatformName === "win32" ? `${product}.exe` : packager.executableName,
        );
  const helper = path.join(
    resources,
    "app.asar",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "t3-release-cache-"));
  const env = packagedProbeEnv(process.env, { ELECTRON_RUN_AS_NODE: "1", T3CODE_HOME: state });
  let result;
  try {
    result = spawnSync(
      executable,
      [
        "-e",
        `require(${JSON.stringify(helper)}).generatePreparedServerCache(${JSON.stringify(resources)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})`,
      ],
      { env, encoding: "utf8", timeout: 120000 },
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
  if (result.status !== 0)
    throw new Error(`Server compile cache generation failed: ${result.error || result.stderr}`);
  console.log("[server-compile-cache] Prepared server bytecode with packaged Electron");
};
