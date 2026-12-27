// @test-input ../.github/workflows/*.{yml,yaml}
// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const Names = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const Job = Schema.Struct({
  if: Schema.optional(Schema.Unknown),
  needs: Schema.optional(Names),
  "runs-on": Schema.optional(Schema.Unknown),
  strategy: Schema.optional(Schema.Unknown),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const Push = Schema.Struct({
  branches: Schema.optional(Names),
  "branches-ignore": Schema.optional(Names),
  tags: Schema.optional(Names),
  "tags-ignore": Schema.optional(Names),
});
const Input = Schema.Struct({ default: Schema.optional(Schema.Unknown) });
const Call = Schema.Struct({
  inputs: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Input))),
});
const Events = Schema.Struct({
  push: Schema.optional(Schema.NullOr(Push)),
  workflow_call: Schema.optional(Schema.NullOr(Call)),
  workflow_run: Schema.optional(Schema.Struct({ workflows: Names })),
});
/** Only what decides whether a push to main asks for a Mac, so that any other valid syntax decodes too. */
const Workflow = Schema.Struct({
  name: Schema.optional(Schema.String),
  on: Schema.Union([Names, Events]),
  jobs: Schema.Record(Schema.String, Job),
});
type Workflow = typeof Workflow.Type;
type Workflows = ReadonlyMap<string, Workflow>;
const decodeWorkflow = Schema.decodeUnknownSync(fromYaml(Workflow));

const eventsOf = ({ on }: Workflow): typeof Events.Type => {
  if (typeof on !== "string" && !("includes" in on)) return on;
  return [on].flat().includes("push") ? { push: null } : {};
};

const includesMain = (patterns: typeof Names.Type) => {
  let included = false;
  for (const pattern of [patterns].flat()) {
    if (NodePath.matchesGlob("main", pattern.replace(/^!/, ""))) {
      included = !pattern.startsWith("!");
    }
  }
  return included;
};

const runsOnPushToMain = (workflow: Workflow) => {
  const { push } = eventsOf(workflow);
  if (push === undefined) return false;
  if (push?.branches !== undefined) return includesMain(push.branches);
  if (push?.["branches-ignore"] !== undefined) return !includesMain(push["branches-ignore"]);
  return push?.tags === undefined && push?.["tags-ignore"] === undefined;
};

const withoutGroups = (condition: string): string => {
  const outer = condition.replace(/\([^()]*\)/g, "");
  return outer === condition ? outer : withoutGroups(outer);
};
const isUpstreamOnly = (condition: string) => {
  const outer = withoutGroups(condition);
  return outer.includes("github.repository == 'pingdotgg/t3code'") && !outer.includes("||");
};

/** The fork skips upstream's jobs, has none of its Blacksmith runners, and skips what needs such a job. */
const neverStarts = (jobs: Workflow["jobs"], name: string): boolean => {
  const { if: condition, needs = [], "runs-on": runner } = jobs[name]!;
  const when = String(condition);
  if (isUpstreamOnly(when) || String(runner).startsWith("blacksmith-")) return true;
  const runsAfterSkippedJobs = /\b(?:always|cancelled|failure)\(\)/.test(when);
  return !runsAfterSkippedJobs && [needs].flat().some((needed) => neverStarts(jobs, needed));
};

// GitHub's own Macs, wherever the label stands: a list, a matrix, an expression or an input.
const HOSTED_MAC = /(?<![\w-])(?:macos|xcode)-(?:\d|latest)/i;

const asksForHostedMac = (workflows: Workflows, { jobs }: Workflow): boolean =>
  Object.entries(jobs).some(([name, job]) => {
    if (neverStarts(jobs, name)) return false;
    const called = workflows.get(job.uses?.replace("./.github/workflows/", "") ?? "");
    const defaults = Object.entries((called && eventsOf(called).workflow_call?.inputs) ?? {}).map(
      ([input, value]) => [input, value?.default] as const,
    );
    const inputs = { ...Object.fromEntries(defaults), ...job.with };
    return (
      HOSTED_MAC.test(JSON.stringify([job["runs-on"], job.strategy, inputs])) ||
      (called !== undefined && asksForHostedMac(workflows, called))
    );
  });

/** The names of the workflows that a push to the fork's main runs and that ask for a hosted Mac. */
const needHostedMac = (sources: Readonly<Record<string, string>>) => {
  const workflows: Workflows = new Map(
    Object.entries(sources).map(([file, source]) => [file, decodeWorkflow(source)]),
  );
  return [...workflows]
    .filter(([, workflow]) => runsOnPushToMain(workflow) && asksForHostedMac(workflows, workflow))
    .map(([file, { name }]) => name ?? `.github/workflows/${file}`);
};

describe("restarts of runs that GitHub gave no Mac", () => {
  it("watch every push run on main that asks for a hosted Mac", () => {
    const directory = new URL("../.github/workflows/", import.meta.url);
    const sources = Object.fromEntries(
      NodeFS.readdirSync(directory)
        .filter((file) => /\.ya?ml$/.test(file))
        .map((file) => [file, NodeFS.readFileSync(new URL(file, directory), "utf8")]),
    );
    const needMac = needHostedMac(sources);
    expect(needMac).toContain("Cache fork Codex for macOS");

    const retry = decodeWorkflow(sources["release-fork-retry.yml"]!);
    expect(eventsOf(retry).workflow_run!.workflows).toEqual(expect.arrayContaining(needMac));
    // A name in the job's own condition would leave a watched workflow without its restart.
    expect(retry.jobs.retry!.if).not.toContain("workflow_run.name");
  });

  const callable = {
    "called.yaml": "{ on: workflow_call, jobs: { build: { runs-on: macos-26 } } }",
    "default.yml":
      "{ on: { workflow_call: { inputs: { ref: , runner: { default: macos-26 } } } }, jobs: { build: { runs-on: '${{ inputs.runner }}' } } }",
  };
  const found = (on: string, jobs: string) =>
    needHostedMac({ ...callable, "ci.yml": `{ on: ${on}, jobs: { ${jobs} } }` });
  const mac = "mac: { runs-on: macos-26 }";
  const upstream = "github.repository == 'pingdotgg/t3code'";

  it.each([
    ["every push", "push", mac],
    ["one of several events", "[pull_request, push]", mac],
    ["a push without filters", "{ push: }", mac],
    ["a push that changes some paths", "{ push: { paths: [apps/**] } }", mac],
    ["one branch name", "{ push: { branches: main } }", mac],
    ["a branch pattern", "{ push: { branches: ['ma*'] } }", mac],
    ["a main that is included again", "{ push: { branches: ['!ma*', main] } }", mac],
    ["ignored other branches", "{ push: { branches-ignore: ['landing-*/**'] } }", mac],
    ["branches beside tags", "{ push: { branches: [main], tags: ['v*'] } }", mac],
    ["a label in capitals", "push", "mac: { runs-on: macOS-latest }"],
    ["a list of labels", "push", "mac: { runs-on: [xcode-27] }"],
    ["a runner group", "push", "mac: { runs-on: { group: macs, labels: [macos-15] } }"],
    [
      "a matrix",
      "push",
      "mac: { runs-on: '${{ matrix.os }}', strategy: { matrix: { os: [ubuntu-24.04, macos-26] } } }",
    ],
    [
      "the fork's side of an expression",
      "push",
      `mac: { runs-on: "\${{ ${upstream} && 'blacksmith-6vcpu-macos-26' || 'macos-26' }}" }`,
    ],
    ["a called workflow", "push", "mac: { uses: ./.github/workflows/called.yaml }"],
    [
      "a called workflow's default",
      "push",
      "mac: { uses: ./.github/workflows/default.yml, with: { ref: main } }",
    ],
    [
      "a condition that upstream does not decide",
      "push",
      `mac: { if: "${upstream} || github.ref_name == 'main'", runs-on: macos-26 }`,
    ],
    [
      "a job that runs after a skipped one",
      "push",
      `first: { if: "${upstream}", runs-on: ubuntu-24.04 }, mac: { needs: first, if: always(), runs-on: macos-26 }`,
    ],
  ])("find a hosted Mac behind %s", (_, on, jobs) => {
    expect(found(on, jobs)).toEqual([".github/workflows/ci.yml"]);
  });

  it.each([
    ["other events", "{ pull_request: , workflow_dispatch: }", mac],
    ["other branches", "{ push: { branches: [release] } }", mac],
    ["an excluded main", "{ push: { branches: ['**', '!main'] } }", mac],
    ["an ignored main", "{ push: { branches-ignore: [main] } }", mac],
    ["tags", "{ push: { tags: ['v*'] } }", mac],
    ["another system", "push", "linux: { runs-on: ubuntu-24.04, name: Sign for macos-26 }"],
    ["an upstream runner", "push", "mac: { runs-on: blacksmith-6vcpu-macos-26 }"],
    [
      "an upstream runner in an expression",
      "push",
      `mac: { runs-on: "\${{ ${upstream} && 'blacksmith-6vcpu-macos-26' || 'ubuntu-24.04' }}" }`,
    ],
    [
      "an input that replaces a Mac default",
      "push",
      "linux: { uses: ./.github/workflows/default.yml, with: { runner: ubuntu-24.04 } }",
    ],
    [
      "an upstream-only job",
      "push",
      `mac: { if: "\${{ !cancelled() && ${upstream} && (inputs.a || inputs.b) }}", runs-on: macos-26 }`,
    ],
    [
      "a job that needs an upstream-only one",
      "push",
      `first: { if: "${upstream}", runs-on: ubuntu-24.04 }, second: { needs: [first], runs-on: ubuntu-24.04 }, mac: { needs: second, runs-on: macos-26 }`,
    ],
    [
      "a job that needs an upstream runner",
      "push",
      "first: { runs-on: blacksmith-2vcpu-ubuntu-2404 }, mac: { needs: first, runs-on: macos-26 }",
    ],
  ])("leave out %s", (_, on, jobs) => {
    expect(found(on, jobs)).toEqual([]);
  });
});
