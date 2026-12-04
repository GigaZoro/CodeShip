import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  generateThirdPartyLicenseManifest,
  shippedThirdPartyLicenses,
} from "../../../scripts/lib/third-party-licenses.ts";
import { generateDeviceStreamScript, generatePreviewStreamScript } from "./generate-device-stream.mts";
import { writeFileIfChanged } from "./write-if-changed.mts";

const mobileRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const workspaceRoot = NodePath.resolve(mobileRoot, "../..");
const licenseModuleRoot = NodePath.join(mobileRoot, ".generated", "third-party-licenses");

// Every module Metro's `extraNodeModules` points at, by the file its `main` names.
export const metroModuleEntries = [
  NodePath.join(licenseModuleRoot, "index.js"),
  NodePath.join(mobileRoot, ".generated", "device-stream", "index.js"),
  NodePath.join(mobileRoot, ".generated", "preview-stream", "index.js"),
];

export async function generateThirdPartyLicenses() {
  const manifest = await generateThirdPartyLicenseManifest(
    shippedThirdPartyLicenses(NodeURL.pathToFileURL(`${workspaceRoot}${NodePath.sep}`)).mobile,
  );
  await Promise.all([
    writeFileIfChanged(
      NodePath.join(licenseModuleRoot, "index.js"),
      `module.exports = ${JSON.stringify(manifest)};\n`,
    ),
    writeFileIfChanged(NodePath.join(licenseModuleRoot, "package.json"), '{"main":"index.js"}\n'),
  ]);
}

// Idempotent: a module whose contents are current is not rewritten.
export const generateMetroModules = () =>
  Promise.all([
    generateThirdPartyLicenses(),
    generateDeviceStreamScript(),
    generatePreviewStreamScript(),
  ]);

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  await generateMetroModules();
}
