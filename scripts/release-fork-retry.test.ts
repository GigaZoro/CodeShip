// @test-input ../.github/workflows/*.{yml,yaml}
// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const Workflow = Schema.Struct({
  name: Schema.optional(Schema.String),
  on: Schema.Unknown,
  jobs: Schema.Unknown,
});
type Workflow = typeof Workflow.Type;
const decodeWorkflow = Schema.decodeUnknownSync(fromYaml(Workflow));
const decodeRetry = Schema.decodeUnknownSync(
  fromYaml(
    Schema.Struct({
      on: Schema.Struct({
        workflow_run: Schema.Struct({ workflows: Schema.Array(Schema.String) }),
      }),
      jobs: Schema.Struct({ retry: Schema.Struct({ if: Schema.String }) }),
    }),
  ),
);

const startsOnPush = ({ on }: Workflow) =>
  [on].flat().includes("push") || Object.hasOwn(Object(on), "push");

// GitHub's own Macs. Upstream's Blacksmith runners have a prefix, which the lookbehind leaves out.
const HOSTED_MAC = /(?<![\w-])(?:macos|xcode)-/i;

const namesHostedMac = (workflows: ReadonlyMap<string, Workflow>, workflow: Workflow): boolean => {
  // A step can mention a Mac, but only the rest of a job can ask for one.
  const text = JSON.stringify([workflow.on, workflow.jobs], (key, value: unknown) =>
    key === "steps" ? undefined : value,
  );
  const calls = [...text.matchAll(/"uses":"\.\/\.github\/workflows\/([^"]+)"/g)];
  return (
    HOSTED_MAC.test(text) ||
    calls.some(([, file]) => {
      const called = workflows.get(file!);
      return called !== undefined && namesHostedMac(workflows, called);
    })
  );
};

/**
 * The workflows that a push starts and that name a hosted Mac. Conditions and branch filters are not
 * read: the retry acts only on failed runs of main, so watching one workflow too many does no harm.
 */
const mayNeedHostedMac = (sources: Readonly<Record<string, string>>) => {
  const workflows = new Map(
    Object.entries(sources).map(([file, source]) => [file, decodeWorkflow(source)]),
  );
  return [...workflows]
    .filter(([, workflow]) => startsOnPush(workflow) && namesHostedMac(workflows, workflow))
    .map(([file, { name }]) => name ?? `.github/workflows/${file}`);
};

describe("restarts of runs that GitHub gave no Mac", () => {
  it("watch every push workflow that names a hosted Mac", () => {
    const directory = new URL("../.github/workflows/", import.meta.url);
    const sources = Object.fromEntries(
      NodeFS.readdirSync(directory)
        .filter((file) => /\.ya?ml$/.test(file))
        .map((file) => [file, NodeFS.readFileSync(new URL(file, directory), "utf8")]),
    );
    const needMac = mayNeedHostedMac(sources);
    expect(needMac).toContain("Cache fork Codex for macOS");

    const retry = decodeRetry(sources["release-fork-retry.yml"]!);
    expect(
      retry.on.workflow_run.workflows,
      "Add the missing workflow to `workflows` in .github/workflows/release-fork-retry.yml",
    ).toEqual(expect.arrayContaining(needMac));
    // A name in the job's own condition would leave a watched workflow without its restart.
    expect(retry.jobs.retry.if).not.toContain("workflow_run.name");
  });

  const callable = {
    "called.yaml": "{ on: workflow_call, jobs: { build: { runs-on: macos-26 } } }",
    "default.yml":
      "{ on: { workflow_call: { inputs: { ref: , runner: { default: macos-26 } } } }, jobs: { build: { runs-on: '${{ inputs.runner }}' } } }",
  };
  const found = (on: string, job: string) =>
    mayNeedHostedMac({ ...callable, "ci.yml": `{ on: ${on}, jobs: { job: ${job} } }` });

  it.each([
    ["every push", "push", "{ runs-on: macos-26 }"],
    ["one of several events", "[pull_request, push]", "{ runs-on: macos-26 }"],
    ["a filtered push", "{ push: { branches: [main] } }", "{ runs-on: macos-26 }"],
    ["a label in capitals", "push", "{ runs-on: macOS-latest }"],
    ["a runner group", "push", "{ runs-on: { group: macs, labels: [xcode-27] } }"],
    [
      "a matrix",
      "push",
      "{ runs-on: '${{ matrix.os }}', strategy: { matrix: { os: [ubuntu-24.04, macos-26] } } }",
    ],
    [
      "a version from a matrix",
      "push",
      "{ runs-on: 'macos-${{ matrix.version }}', strategy: { matrix: { version: [15, 26] } } }",
    ],
    [
      "one side of an expression",
      "push",
      "{ runs-on: \"${{ github.repository == 'pingdotgg/t3code' && 'blacksmith-6vcpu-macos-26' || 'macos-26' }}\" }",
    ],
    ["a called workflow", "push", "{ uses: ./.github/workflows/called.yaml }"],
    ["a called workflow's default", "push", "{ uses: ./.github/workflows/default.yml }"],
    ["a condition", "push", "{ if: github.repository == 'pingdotgg/t3code', runs-on: macos-26 }"],
  ])("find a hosted Mac behind %s", (_, on, job) => {
    expect(found(on, job)).toEqual([".github/workflows/ci.yml"]);
  });

  it.each([
    ["other events", "{ pull_request: , workflow_dispatch: }", "{ runs-on: macos-26 }"],
    ["another system", "push", "{ runs-on: ubuntu-24.04 }"],
    ["an upstream runner", "push", "{ runs-on: blacksmith-6vcpu-macos-26 }"],
    [
      "a step that mentions one",
      "push",
      "{ runs-on: ubuntu-24.04, steps: [{ run: echo macos-26 }] }",
    ],
  ])("leave out %s", (_, on, job) => {
    expect(found(on, job)).toEqual([]);
  });
});
