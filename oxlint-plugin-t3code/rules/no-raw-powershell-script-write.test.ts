import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-powershell-script-write");

describe("t3code/no-raw-powershell-script-write", () => {
  rule.valid(
    "allows the shared writer, other files, reads, and paths the source cannot name",
    `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
      import { writePowerShellScript } from "../process/powerShellScript.ts";

      export const writeScript = (fileSystem: any, directory: string, text: string) =>
        writePowerShellScript(fileSystem, NodePath.join(directory, "command.ps1"), text);
      export const writeBash = (directory: string, text: string) =>
        NodeFS.writeFileSync(NodePath.join(directory, "command.sh"), text);
      export const readScript = (directory: string) =>
        NodeFS.readFileSync(NodePath.join(directory, "command.ps1"), "utf8");
      export const helper = (fileSystem: any, scriptPath: string, text: string) =>
        fileSystem.writeFileString(scriptPath, text);
      export const moveAway = (directory: string) =>
        NodeFS.renameSync(NodePath.join(directory, "run.ps1"), NodePath.join(directory, "run.old"));
      export const installer = "irm https://t3.codes/install.ps1 | iex";
      export const settings = (directory: string, contents: string) =>
        writeFileStringAtomically({ filePath: NodePath.join(directory, "settings.json"), contents });
    `,
  );

  rule.invalid(
    "reports a .ps1 written straight to its path.join",
    `
      import * as NodePath from "node:path";

      export const write = (fileSystem: any, directory: string, text: string) =>
        fileSystem.writeFileString(NodePath.join(directory, "command.ps1"), text);
    `,
    (output) => {
      assert.match(output, /writePowerShellScript/);
      assert.match(output, /BOM/);
    },
  );

  rule.invalid(
    "reports a .ps1 named by a const in an enclosing function",
    `
      import * as NodePath from "node:path";

      export const make = (fileSystem: any, directory: string) => {
        const scriptPath = NodePath.join(directory, "vsdbg.ps1");
        return (text: string) => fileSystem.writeFileString(scriptPath, text);
      };
    `,
  );

  rule.invalid(
    "reports a .ps1 named by a template literal in a sync write",
    `
      import * as NodeFS from "node:fs";

      export const write = (directory: string, text: string) =>
        NodeFS.writeFileSync(\`\${directory}/run.PS1\`, text);
    `,
  );

  rule.invalid(
    "reports a temp file renamed to a .ps1",
    `
      import * as NodeFS from "node:fs";

      export const finish = (temp: string, directory: string) =>
        NodeFS.renameSync(temp, directory + "\\\\run.ps1");
    `,
  );
  rule.invalid(
    "reports a template literal that ends in a const file name",
    `
      import * as NodeFS from "node:fs";

      const SCRIPT_NAME = "run.ps1";
      export const write = (directory: string, text: string) =>
        NodeFS.writeFileSync(\`\${directory}/\${SCRIPT_NAME}\`, text);
    `,
  );

  rule.invalid(
    "reports a .ps1 written by the shared atomic writer",
    `
      import * as NodePath from "node:path";
      import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

      export const write = (directory: string, contents: string) => {
        const filePath = NodePath.join(directory, "run.ps1");
        return writeFileStringAtomically({ filePath, contents });
      };
    `,
  );

  rule.invalid(
    "reports a .ps1 written through an Effect FileSystem sink",
    `
      import * as NodePath from "node:path";

      export const sink = (fileSystem: any, directory: string) =>
        fileSystem.sink(NodePath.join(directory, "run.ps1"));
    `,
  );
});
