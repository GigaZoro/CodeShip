import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-node-flags-for-exec-path");

describe("t3code/no-node-flags-for-exec-path", () => {
  rule.valid(
    "allows a subcommand, a script path, and flags for other programs",
    `
      import * as NodeChildProcess from "node:child_process";

      export const pin = (dbPath: string) =>
        NodeChildProcess.spawn(process.execPath, ["__wal-pin", dbPath]);
      export const script = (entry: string) => NodeChildProcess.spawn(process.execPath, [entry, "-e"]);
      export const other = NodeChildProcess.spawn("node", ["-e", "1"]);
      export const computed = (args: string[]) => NodeChildProcess.spawn(process.execPath, args);
    `,
  );

  rule.valid(
    "allows a local variable named process",
    `
      import * as NodeChildProcess from "node:child_process";

      export const run = (process: { execPath: string }) =>
        NodeChildProcess.spawn(process.execPath, ["-e", "1"]);
    `,
  );

  rule.invalid(
    "reports an inline script run through process.execPath",
    `
      import * as NodeChildProcess from "node:child_process";

      export const pin = (dbPath: string) =>
        NodeChildProcess.spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", "", dbPath]);
    `,
    (output) => {
      assert.match(output, /single executable/);
      assert.match(output, /subcommand/);
    },
  );

  rule.invalid(
    "reports a flag held in a constant",
    `
      import * as NodeChildProcess from "node:child_process";

      const EVAL = "-e";
      export const run = NodeChildProcess.execFileSync(process.execPath, [EVAL, "1"]);
    `,
  );

  rule.invalid(
    "reports an Effect child process command",
    `
      import { ChildProcess } from "effect/unstable/process";

      export const command = ChildProcess.make(process.execPath, ["--experimental-strip-types", "x.ts"]);
    `,
  );
});
