// @test-input ../../../../.github/workflows/*.yml
// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as GitHub does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { fromYaml } from "../schemaYaml.ts";

const Env = Schema.optional(Schema.Record(Schema.String, Schema.Unknown));
const Step = Schema.Struct({ run: Schema.optional(Schema.String), env: Env });
const decodeWorkflow = Schema.decodeSync(
  fromYaml(
    Schema.Struct({
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({ steps: Schema.optional(Schema.Array(Step)) }),
      ),
    }),
  ),
);
const workflows = NodePath.resolve(import.meta.dirname, "../../../../.github/workflows");

/** Read by a Vite config, which loads before the test setup clears it. */
const READ_BY_CONFIG = new Set(["T3CODE_UPGRADE_CHAOS"]);

const givenToTests = NodeFS.readdirSync(workflows)
  .filter((file) => file.endsWith(".yml"))
  .flatMap((file) =>
    Object.values(decodeWorkflow(NodeFS.readFileSync(NodePath.join(workflows, file), "utf8")).jobs),
  )
  .flatMap((job) => job.steps ?? [])
  .filter((step) => /\bvp (?:run )?test\b/.test(step.run ?? ""))
  .flatMap((step) => Object.keys(step.env ?? {}))
  .filter((name) => name.startsWith("T3CODE_") && !READ_BY_CONFIG.has(name));

describe("provider test setup", () => {
  it("clears the agent's own T3 state but keeps what a workflow gives its tests", async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(givenToTests).toContain("T3CODE_UPGRADE_CHAOS_ARTIFACTS");
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", undefined);
    vi.stubEnv("T3CODE_THREAD_ID", "the agent's thread");
    for (const name of givenToTests) vi.stubEnv(name, "set by the workflow");

    vi.resetModules();
    await import("./providerEnv.ts");

    expect(process.env).not.toHaveProperty("T3CODE_THREAD_ID");
    expect(givenToTests.filter((name) => process.env[name] === undefined)).toEqual([]);
  });

  it.each([undefined, "24.14.0"])(
    "starts the run's own Node where Vite+'s launcher would look a version up (inherited: %s)",
    async (inherited) => {
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv("VP_NODE_VERSION", inherited);

      vi.resetModules();
      await import("./providerEnv.ts");

      expect(process.env.VP_NODE_VERSION).toBe(process.versions.node);
    },
  );
});
