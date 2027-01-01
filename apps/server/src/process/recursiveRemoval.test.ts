// @effect-diagnostics nodeBuiltinImport:off -- Inspect production sources, including unbundled scripts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync, Visitor } from "vite-plus";
import { expect, it } from "vite-plus/test";

// Keep exceptions specific to the argument and count. A second call in an approved file
// needs its own review. Scoped temp directories also use recursive rm in their finalizer.
const bounded = [
  "cloud/serviceSelectionLock.ts rmSync candidate", // a single owner marker
  "cliCompileCache.ts rmSync NodePath.join(directory,entry.name)", // AppImage startup before the server runs
  "commandRunner/CommandRunner.ts remove folder", // one command log and receipt
  "device/AgentDeviceShim.ts remove path.join(dir,session)", // session target records
  "device/SimlockDeviceHost.ts remove lease.dir",
  "device/SimlockDeviceHost.ts remove dir", // device lease metadata
  "persistence/initializeV2Database.ts remove path.join(directory,entry)",
  "persistence/initializeV2Database.ts temp .v2-import-", // one SQLite snapshot
  "provider/AntigravityInstallation.ts temp active.json.",
  "provider/AntigravityInstallation.ts temp active.json.",
  "provider/CodexInstallation.ts temp .active-", // one active-version pointer
  "provider/Drivers/AntigravityDriver.ts temp t3-antigravity-setup-",
  "provider/Drivers/AntigravityDriver.ts temp t3-antigravity-login-",
  "provider/Drivers/ClaudeSettingsCascade.ts temp t3-claude-settings-",
  "provider/antigravityAuthSupport.ts remove home", // credentials and links to shared data
  "provider/antigravityUsageLimits.ts remove input.usageHome",
  "provider/antigravityUsageLimits.ts remove input.usageHome",
  "provider/providerLoginHome.ts remove home", // unpublished sign-in state
  "speech/postProcessing.ts temp t3-voice-cleanup-",
  "textGeneration/AntigravityTextGeneration.ts temp t3-antigravity-text-",
  "textGeneration/ClaudeTextGeneration.ts temp t3code-claude-title-",
  "textGeneration/CodexTextGeneration.ts temp t3code-codex-probe-",
  "textGeneration/CodexTextGeneration.ts remove path.dirname(filePath)", // generated text
  "usage/UsageService.ts temp usage-host-id.",
  "usage/UsageService.ts remove temporary", // unfinished snapshot
  "vcs/GitVcsDriverCore.ts temp push-", // a hook
  "vcs/GitVcsDriverCore.ts temp t3code-commit-index-",
  "vcs/GitVcsDriverCore.ts temp {prefix}",
  "vcs/checkpointCaptureIndex.ts remove path.join(root,entry)",
  "vcs/checkpointCaptureIndex.ts remove path.join(root,entry)", // index and metadata
  "config.ts temp {prefix:baseDirOrPrefix.prefix}", // ServerConfig.makeTest only
];

function removals(file: string, source: string) {
  const found: string[] = [];
  const { program, errors } = parseSync(file, source);
  expect(errors, file).toEqual([]);
  const text = (part: { start: number; end: number }) =>
    source.slice(part.start, part.end).replaceAll(/\s/g, "");
  const aliases = new Map<string, string>();
  const recursive = new Set<string>();
  const recursiveOptions = (options: string) =>
    /(?:^|[,{])["']?recursive["']?(?:\s*[:,}]|$)/.test(options) &&
    !/recursive:false[,}]/.test(options);
  new Visitor({
    ImportSpecifier(node) {
      if (node.imported.type === "Identifier") aliases.set(node.local.name, node.imported.name);
    },
    VariableDeclarator(node) {
      if (node.id.type === "Identifier" && node.init && recursiveOptions(text(node.init)))
        recursive.add(node.id.name);
    },
    CallExpression(node) {
      const first = node.arguments[0];
      const options = node.arguments[1];
      const callee = node.callee;
      const name =
        callee.type === "Identifier"
          ? (aliases.get(callee.name) ?? callee.name)
          : callee.type === "MemberExpression"
            ? text(callee.property).replaceAll(/["']/g, "")
            : "";
      const arg = first ? text(first) : "";
      if (name === "makeTempDirectoryScoped") {
        const prefix = /prefix:["'`]([^"'`$]*)/.exec(arg)?.[1];
        found.push(`${file} temp ${prefix ?? arg}`);
      } else if (
        options &&
        ["remove", "rm", "rmSync", "rmdir", "rmdirSync"].includes(name) &&
        (recursiveOptions(text(options)) || recursive.has(text(options)))
      ) {
        found.push(`${file} ${name} ${arg}`);
      }
    },
  }).visit(program);
  return found;
}

it("detects aliases, multiple lines, shared recursive options and scope finalizers", () => {
  expect(
    removals(
      "a.ts",
      `
    import {rm as discard} from "node:fs/promises";
    const options = { recursive: true };
    discard(dir, options);
    fs.remove(stage, {
      force: true, recursive: true,
    });
    fs.makeTempDirectoryScoped({prefix: "clone-"});
    fs.remove(file);
    fs.mkdir(dir, options);
  `,
    ),
  ).toEqual(["a.ts rm dir", "a.ts remove stage", "a.ts temp clone-"]);
});

it("keeps bulk recursive deletes out of the server process", () => {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const found: string[] = [];
  for (const relative of NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const file = relative.replaceAll("\\", "/");
    if (
      !/\.[cm]?[jt]sx?$/.test(file) ||
      /\.(test|testkit|spec)\.|(^|\/)(testing|testkit|testUtils)\//.test(file)
    )
      continue;
    // These run outside the server process.
    if (["serviceLauncher.ts", "cli/uninstall.ts", "process/removeTreeChild.ts"].includes(file))
      continue;
    const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    if (/recursive|makeTempDirectoryScoped/.test(source)) found.push(...removals(file, source));
  }
  expect(found.toSorted()).toEqual(bounded.toSorted());
});
