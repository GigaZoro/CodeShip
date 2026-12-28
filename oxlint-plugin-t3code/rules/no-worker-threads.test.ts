import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-worker-threads");

describe("t3code/no-worker-threads", () => {
  rule.valid(
    "allows the types of the module and other text",
    `
      import type * as NodeWorkerThreads from "node:worker_threads";

      export type { Worker } from "node:worker_threads";
      export type Port = import("node:worker_threads").MessagePort;
      export const end = (worker: NodeWorkerThreads.Worker) => worker.terminate();
      export const topic = "About worker_threads";
    `,
  );

  rule.invalid(
    "reports the module's import",
    `
      import * as NodeWorkerThreads from "node:worker_threads";

      export const start = (file: URL) => new NodeWorkerThreads.Worker(file);
    `,
    (output) => {
      assert.match(output, /windowsStartTurns/);
    },
  );

  rule.invalid(
    "reports a named import under the module's bare name",
    `
      import { Worker as Thread } from "worker_threads";

      export const start = (file: string) => new Thread(file);
    `,
  );

  rule.invalid(
    "reports a dynamic import",
    `
      export const load = () => import(\`node:worker_threads\`);
    `,
  );

  rule.invalid(
    "reports a re-export",
    `
      export { Worker } from "node:worker_threads";
    `,
  );

  rule.invalid(
    "reports a load through a function",
    `
      export const { Worker } = process.getBuiltinModule("worker_threads");
    `,
  );
});
