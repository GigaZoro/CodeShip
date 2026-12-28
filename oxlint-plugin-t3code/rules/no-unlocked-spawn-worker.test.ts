import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unlocked-spawn-worker");

describe("t3code/no-unlocked-spawn-worker", () => {
  rule.valid(
    "allows a worker that takes the lock, and one that starts no process",
    `
      import { lockedSource } from "./windowsSpawnLock.ts";

      export const spawner = \`
        const { parentPort } = require("node:worker_threads");
        const { spawn } = require("node:child_process");
        \${lockedSource}
        parentPort.on("message", ({ command }) => whenAlone(() => spawn(command)));
      \`;
      export const reader = \`
        const { parentPort } = require("node:worker_threads");
        parentPort.postMessage(require("node:fs").readFileSync("/proc/meminfo", "utf8"));
      \`;
    `,
  );

  rule.valid(
    "allows a script that starts processes in a process of its own",
    `
      export const script = \`require("node:child_process").spawnSync("/usr/bin/vm_stat")\`;
    `,
  );

  rule.invalid(
    "reports a worker that starts processes without the lock",
    `
      const limit = 4;
      export const spawner = \`
        const { parentPort } = require("node:worker_threads");
        const { spawn } = require("node:child_process");
        const limit = \${limit};
        parentPort.on("message", ({ command }) => spawn(command));
      \`;
    `,
    (output) => {
      assert.match(output, /joinWindowsSpawnLock/);
    },
  );
});
