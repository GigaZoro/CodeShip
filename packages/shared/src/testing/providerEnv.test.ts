// @test-input ../../../../.github/workflows/*.yml
// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as GitHub does.
import * as NodeChildProcess from "node:child_process";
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

const loadSetupWith = async (env: Readonly<Record<string, string>>) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.resetModules();
  await import("./providerEnv.ts");
};

/** The reporter Vitest picks when a test starts it: "minimal" when it sees an AI agent. */
const nestedReporter = () =>
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      'import { configDefaults } from "vite-plus/test/config";' +
        "process.stdout.write(String(configDefaults.reporters[0]));",
    ],
    {
      cwd: import.meta.dirname,
      encoding: "utf8",
      // Vitest knows some agents by these three, which a test setup has to leave alone.
      env: { ...process.env, PATH: "", TERM_PROGRAM: "", EDITOR: "" },
    },
  );

describe("provider test setup", () => {
  it.each(["AI_AGENT", "CLAUDECODE", "CURSOR_AGENT", "GEMINI_CLI", "OPENCODE"])(
    "a tool that a test starts does not learn of the agent from %s",
    async (name) => {
      await loadSetupWith({ [name]: "1" });
      expect(nestedReporter()).toBe("default");
    },
  );

  it("a tool that a test starts does not learn of the agent whose shell runs this test", async () => {
    await loadSetupWith({});
    expect(nestedReporter()).toBe("default");
  });

  it("clears the agent's own T3 state but keeps what a workflow gives its tests", async () => {
    expect(givenToTests).toContain("T3CODE_UPGRADE_CHAOS_ARTIFACTS");
    await loadSetupWith({
      T3CODE_THREAD_ID: "the agent's thread",
      ...Object.fromEntries(givenToTests.map((name) => [name, "set by the workflow"])),
    });

    expect(process.env).not.toHaveProperty("T3CODE_THREAD_ID");
    expect(givenToTests.filter((name) => process.env[name] === undefined)).toEqual([]);
  });
});
