// @effect-diagnostics nodeBuiltinImport:off - Compares the workflow with the packages on disk.
// @test-input ../.github/workflows/windows-suite-fork.yml
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { runCommands, SUITE_PARTS } from "./windows-suite.ts";

const Step = Schema.Struct({
  name: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  "working-directory": Schema.optional(Schema.String),
});
const Job = Schema.Struct({
  strategy: Schema.optional(
    Schema.Struct({ matrix: Schema.Record(Schema.String, Schema.Unknown) }),
  ),
  steps: Schema.Array(Step),
});
const { jobs } = Schema.decodeSync(
  fromYaml(Schema.Struct({ jobs: Schema.Record(Schema.String, Job) })),
)(
  NodeFS.readFileSync(
    new URL("../.github/workflows/windows-suite-fork.yml", import.meta.url),
    "utf8",
  ),
);
const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

it("runs each package's tests, each proof and the tests outside the packages in exactly one job", () => {
  expect(
    Object.entries(jobs).map(([id, { strategy, steps }]) => {
      const test = steps.find((step) => step.name === "Test");
      return [id, strategy?.matrix, test?.["working-directory"] ?? ".", test?.run];
    }),
  ).toEqual([
    [
      "server",
      { shard: [1, 2, 3, 4, 5, 6, 7, 8] },
      "apps/server",
      "vp test run --shard ${{ matrix.shard }}/${{ strategy.job-total }}",
    ],
    // The one server test the shards leave out.
    ["upgrade", undefined, "apps/server", "vp test run"],
    ["web", undefined, ".", "vp run --filter @t3tools/web test"],
    [
      "packages",
      { part: [...SUITE_PARTS.keys()] },
      ".",
      'node scripts/windows-suite.ts "${{ matrix.part }}"',
    ],
  ]);

  const onDisk = readWorkspace().flatMap(({ dir }) => {
    const manifest = new URL(`../${dir}/package.json`, import.meta.url);
    return Object.keys(decodeManifest(NodeFS.readFileSync(manifest, "utf8")).scripts ?? {})
      .filter((script) => script === "test" || script.startsWith("prove:"))
      .map((script) => `${dir}: vp run ${script}`);
  });
  expect(
    [
      "apps/server: vp run test",
      "apps/web: vp run test",
      ...Array.from(SUITE_PARTS.values())
        .flat()
        .map(([folder, ...command]) => `${folder}: ${command.join(" ")}`),
    ].toSorted(),
  ).toEqual(
    [
      ...onDisk,
      ".: vp test run --project root integration/",
      ".: node --test .github/scripts/*.test.cjs",
    ].toSorted(),
  );
});

it("runs every command of a part and fails with each one that failed", () => {
  const exit = (code: number, folder: string) =>
    [folder, "node", "-e", `process.exit(${code})`] as const;
  expect(() => runCommands([exit(3, "scripts"), exit(0, "docs"), exit(4, "apps")])).toThrow(
    "Failed: node -e process.exit(3) (in scripts), node -e process.exit(4) (in apps)",
  );
  expect(() => runCommands([exit(0, "docs")])).not.toThrow();
});
