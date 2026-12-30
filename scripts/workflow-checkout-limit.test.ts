// A checkout whose transfer went silent held a Windows check, and the landing waiting on it, until someone cancelled
// the run (AB#19498).
// @test-input ../.github/workflows/*-fork*.yml
// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const Unnamed = Schema.Record(Schema.String, Schema.Unknown);
const decodeWorkflow = Schema.decodeUnknownSync(
  fromYaml(
    Schema.Struct({
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({ steps: Schema.optional(Schema.Array(Unnamed)) }),
      ),
    }),
  ),
);

const workflows = new URL("../.github/workflows/", import.meta.url);
const checkouts = NodeFS.readdirSync(workflows)
  .filter((file) => /-fork.*\.yml$/.test(file))
  .flatMap((file) =>
    Object.entries(
      decodeWorkflow(NodeFS.readFileSync(new URL(file, workflows), "utf8")).jobs,
    ).flatMap(([job, { steps = [] }]) =>
      steps
        .filter((step) => String(step.uses).startsWith("actions/checkout@"))
        .map((step) => ({ where: `${file} ${job}`, step })),
    ),
  );

describe("checkouts of the fork's workflows", () => {
  it("are found", () => {
    expect(checkouts.length).toBeGreaterThan(10);
  });

  it.each(checkouts)("$where ends within minutes and tries a silent transfer again", ({ step }) => {
    expect(step["timeout-minutes"]).toBeLessThanOrEqual(10);
    // Git gives up on a transfer this slow for this long, and actions/checkout then fetches again, up to twice.
    expect(step.env).toEqual({ GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60" });
  });
});
