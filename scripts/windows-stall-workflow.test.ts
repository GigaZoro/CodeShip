// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CASE_HISTORY_DIR, CASE_TIMINGS_ENV, JOB_NAME } from "./lib/windows-case-timings.ts";

// Unnamed keys are kept, so an exact comparison also sees an added `if:`, `with:` or `env:`.
const withRest = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
const Permissions = Schema.Record(Schema.String, Schema.String);
const decodeWorkflow = Schema.decodeUnknownSync(
  fromYaml(
    withRest({
      permissions: Schema.optional(Permissions),
      jobs: Schema.Record(
        Schema.String,
        withRest({
          name: Schema.optional(Schema.String),
          "runs-on": Schema.optional(Schema.String),
          permissions: Schema.optional(Permissions),
          strategy: Schema.optional(
            withRest({
              matrix: Schema.Record(
                Schema.String,
                Schema.Array(Schema.Union([Schema.String, Schema.Number])),
              ),
            }),
          ),
          needs: Schema.optional(Schema.Array(Schema.String)),
          steps: Schema.optional(
            Schema.Array(
              withRest({
                name: Schema.optional(Schema.String),
                uses: Schema.optional(Schema.String),
                run: Schema.optional(Schema.String),
                env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
                with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);

const workflows = {
  "changed files": decodeWorkflow(
    NodeFS.readFileSync(
      new URL("../.github/workflows/windows-check-fork.yml", import.meta.url),
      "utf8",
    ),
  ),
  "full suite": decodeWorkflow(
    NodeFS.readFileSync(
      new URL("../.github/workflows/windows-suite-fork.yml", import.meta.url),
      "utf8",
    ),
  ),
};

const windowsJobs = Object.entries(workflows).flatMap(([workflow, { jobs, ...workflowLevel }]) =>
  Object.values(jobs)
    .filter((job) => job["runs-on"]?.startsWith("windows"))
    .map((job) => ({
      ...job,
      workflow,
      workflowLevel,
      permissions: job.permissions ?? workflowLevel.permissions,
    })),
);

// The sampler finds its own job in the run's job list by this name, so it must be the name GitHub shows.
const jobNames = ({ name = "", strategy }: (typeof windowsJobs)[number]) =>
  Object.entries(strategy?.matrix ?? {}).reduce(
    (names, [key, values]) =>
      names.flatMap((each) =>
        values.map((value) => each.replace(`\${{ matrix.${key} }}`, String(value))),
      ),
    [name],
  );
const strings = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value && typeof value === "object"
      ? Object.values(value).map(strings).join("\n")
      : "";
// A quoted literal ends at a quote that does not start a '' escape. Each alternative here starts on
// a different character, so an unclosed ${{ costs linear time rather than exponential.
const literal = /'(?:[^']|'')*'(?!')/g;
const interpolation = /\$\{\{((?:[^'}]|\}(?!\})|'(?:[^']|'')*'(?!'))*)\}\}/g;
const interpolations = (value: unknown): string[] =>
  typeof value === "string"
    ? Array.from(value.matchAll(interpolation), ([, inner = ""]) => inner)
    : value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, each]) => [
          ...interpolations(key),
          ...interpolations(each),
        ])
      : [];
type Fields = { readonly [key: string]: unknown };
// What GitHub evaluates is each ${{ }} in a key or a value, and the job's and steps' own `if:` whole.
// An allowlist: only dotted `github` properties other than the token pass, because the token also
// rides along as `toJSON (github)`, `github.*` or `SECRETS['X']`; the bracket form is refused
// whatever it names. Literals are blanked first.
const contextReads = (job: Fields & { readonly steps?: ReadonlyArray<Fields> }) =>
  [...interpolations(job), job.if, ...(job.steps ?? []).map((step) => step.if)]
    .filter((expression): expression is string => typeof expression === "string")
    .flatMap(
      (expression) =>
        expression
          .replace(literal, "''")
          .match(/(?<![\w.-])(?:secrets|github(?!\s*\.\s*(?!token\b)[a-z_]))(?![\w-])/gi) ?? [],
    );
const shards = (name: (shard: number) => string) =>
  Array.from({ length: 8 }, (_, index) => name(index + 1));

describe("Windows stall diagnostics", () => {
  it("sample every Windows test job of the changed-files and full-suite runs", () => {
    expect(windowsJobs.flatMap(jobNames)).toEqual([
      "Windows checks",
      ...shards((shard) => `Windows ${shard}/8`),
      ...shards((shard) => `Server ${shard}`),
      "Web",
      "Other packages",
    ]);
  });

  describe.each(windowsJobs)("$workflow job $name", (job) => {
    const steps = job.steps ?? [];
    const start = steps.filter((step) => step.name === "Start Windows stall sampler");
    const publish = steps.filter((step) => step.name === "Publish Windows stall diagnostics");
    // Windows paths ignore case, and a step's name labels it without running anything.
    const namedOutside = (script: string, owners: ReadonlyArray<(typeof steps)[number]>) =>
      strings({
        ...job,
        steps: steps
          .filter((step) => !owners.includes(step))
          .map((step) => ({ ...step, name: undefined })),
      })
        .toLowerCase()
        .includes(script);

    it("starts the sampler under its own job name right after checkout, before any install or test", () => {
      expect(start).toHaveLength(1);
      expect(namedOutside("windows-stall-sampler.ps1", [...start, ...publish])).toBe(false);
      const checkout = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkout).toBe(0);
      expect(steps.indexOf(start[0]!)).toBe(checkout + 1);
      expect(start[0]).toEqual({
        name: "Start Windows stall sampler",
        "continue-on-error": true,
        shell: "pwsh",
        env: {
          WINDOWS_DIAGNOSTICS_TOKEN: "${{ github.token }}",
          WINDOWS_DIAGNOSTICS_JOB: job.name,
        },
        run: "./.github/scripts/windows-stall-sampler.ps1 -Mode Start",
      });
    });

    it("gives the token only to the step that reads the job start", () => {
      expect(job.permissions).toEqual({ actions: "read", contents: "read" });
      expect(
        contextReads({
          ...job,
          steps: steps.map((step) => (step === start[0] ? { ...step, env: undefined } : step)),
        }),
      ).toEqual([]);
    });

    it("publishes the bounded diagnostics once, last, whatever the tests did", () => {
      expect(publish).toHaveLength(1);
      expect(namedOutside("windows-stall-report.cjs", publish)).toBe(false);
      expect(steps.at(-1)).toBe(publish[0]);
      expect(publish[0]).toEqual({
        name: "Publish Windows stall diagnostics",
        if: "always()",
        "continue-on-error": true,
        "timeout-minutes": 2,
        shell: "pwsh",
        run: [
          "node .github/scripts/windows-stall-report.cjs",
          "./.github/scripts/windows-stall-sampler.ps1 -Mode Diagnostics",
          "",
        ].join("\n"),
      });
    });
  });

  describe("token check", () => {
    type Job = Parameters<typeof contextReads>[0];

    it.each<[string, Job]>([
      ["toJSON with a space before the call", { env: { CONTEXT: "${{ toJSON (github) }}" } }],
      ["a grouped context", { env: { CONTEXT: "${{ toJSON((github)) }}" } }],
      ["a call over several lines", { env: { CONTEXT: "${{ toJSON(\n  github\n) }}" } }],
      ["the object wildcard", { env: { CONTEXT: "${{ join(github.*, ',') }}" } }],
      ["closing braces inside a literal", { env: { CONTEXT: "${{ format('}}', github) }}" } }],
      ["the bracket form in capitals", { env: { CONTEXT: "${{ SECRETS['GITHUB_TOKEN'] }}" } }],
      ["a spaced property", { env: { CONTEXT: "${{ github . TOKEN }}" } }],
      ["the bracket form even for another property", { env: { REF: "${{ github['sha'] }}" } }],
      ["an expression in a mapping key", { steps: [{ env: { "${{ github.token }}": "x" } }] }],
      ["a step condition", { steps: [{ if: "github.token != ''" }] }],
      [
        "a quoted expression under an env key named if",
        { steps: [{ env: { if: "'${{ github.token }}' != ''" } }] },
      ],
    ])("reports %s", (_, job) => {
      expect(contextReads(job)).not.toEqual([]);
    });

    it.each<[string, Job]>([
      ["a job condition on a named property", { if: "github.repository != 'pingdotgg/t3code'" }],
      [
        "named properties",
        {
          env: {
            REF: "${{ github.event_name == 'workflow_dispatch' && inputs.ref || github.sha }}",
          },
        },
      ],
      [
        "context names inside a literal",
        { steps: [{ env: { KEY: "${{ hashFiles('.github/secrets/github') }}" } }] },
      ],
      [
        "the outputs of a step called github",
        { steps: [{ env: { OUT: "${{ steps.github.outputs.path }}" } }] },
      ],
      ["text outside any expression", { steps: [{ run: 'Write-Host "runner (GitHub) secrets"' }] }],
      ["plain text under an env key named if", { steps: [{ env: { if: "github.token" } }] }],
    ])("passes %s", (_, job) => {
      expect(contextReads(job)).toEqual([]);
    });

    it("scans an unclosed expression before many quoted strings in linear time", () => {
      const cpu = process.cpuUsage();
      expect(contextReads({ steps: [{ run: `\${{ ${"'a' ".repeat(19)}` }] })).toEqual([]);
      expect(process.cpuUsage(cpu).user).toBeLessThan(100_000);
    });
  });
});

describe("first-attempt test timings in the full suite", () => {
  const { jobs } = workflows["full suite"];
  const windows = Object.entries(jobs).filter(([, job]) => job["runs-on"]?.startsWith("windows"));
  const records = "${{ runner.temp }}/windows-case-timings";
  const historyCache = {
    path: CASE_HISTORY_DIR,
    key: "windows-case-history-v1-${{ github.run_id }}-${{ github.run_attempt }}",
    enableCrossOsArchive: true,
  };
  const artifact = "windows-case-timings-${{ github.run_attempt }}-";
  const comparison = ["Restore", "Compare", "Upload"].map(
    (verb) => `${verb} first-attempt test timing${verb === "Restore" ? " history" : "s"}`,
  );

  describe.each(windows)("job %s", (key, job) => {
    const steps = job.steps ?? [];
    const test = steps.find((step) => step.name === "Test");
    const [restore, compare, upload] = comparison.map((name) =>
      steps.find((step) => step.name === name),
    );

    it("records the Test step and compares it after, before the diagnostics publish", () => {
      expect(test?.env?.[CASE_TIMINGS_ENV]).toBe(records);
      expect(steps.slice(steps.indexOf(test!) + 1).map(({ name }) => name)).toEqual([
        ...comparison,
        "Publish Windows stall diagnostics",
      ]);
    });

    it("compares whatever the tests did, under the job's own name and test runs", () => {
      expect([restore, compare, upload].map((step) => step?.if)).toEqual([
        "always()",
        "always()",
        "always()",
      ]);
      expect(restore?.with).toEqual({
        ...historyCache,
        "restore-keys": "windows-case-history-v1-",
      });
      expect(compare?.run).toBe("node .github/scripts/windows-case-timings.cjs job");
      expect(compare?.env).toEqual({
        [CASE_TIMINGS_ENV]: records,
        WINDOWS_CASE_TIMINGS_JOB: job.name,
        // The Test step's runs, by runner and the folder each runs from.
        WINDOWS_CASE_TIMINGS_RUNS: {
          server: "vitest:apps/server",
          web: "vitest:apps/web",
          packages: "${{ steps.test.outputs.runs }}",
        }[key],
      });
      expect(upload?.with).toMatchObject({ path: records, "if-no-files-found": "ignore" });
      expect(String(upload?.with?.name).startsWith(artifact)).toBe(true);
    });
  });

  it("names every test run the Other packages job starts", () => {
    const run = jobs.packages?.steps?.find((step) => step.name === "Test")?.run ?? "";
    const loop = run.slice(run.indexOf("foreach"), run.indexOf("Pop-Location"));

    expect({
      output: run.includes(
        `$runs = @($packages | ForEach-Object { "vitest:$_" }) + 'vitest:.' + 'node:.'
"runs=$($runs -join ',')" >> $env:GITHUB_OUTPUT`,
      ),
      perPackage: loop.match(/^\s*vp run test$/gm)?.length,
      afterLoop: run.slice(run.indexOf("Pop-Location")).match(/^\s*(?:vp test run|node --test)\b/gm)
        ?.length,
      nodeReporter: run.includes(
        "--test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/lib/windows-case-timings-node.ts --test-reporter-destination=stdout",
      ),
    }).toEqual({ output: true, perPackage: 1, afterLoop: 2, nodeReporter: true });
  });

  it("names each job's artifact once, so the run reads every job", () => {
    const names = windows.map(
      ([, job]) => job.steps?.find((step) => step.name === comparison[2])?.with?.name,
    );
    expect(new Set(names).size).toBe(windows.length);
  });

  it("judges the whole run after every Windows job, from all of their artifacts", () => {
    const timings = jobs.timings;
    const steps = timings?.steps ?? [];
    const step = (name: string) => steps.find((each) => each.name === name);
    const expectedJobs = windows.flatMap(([, job]) =>
      jobNames(job as (typeof windowsJobs)[number]),
    );

    expect({
      needs: timings?.needs,
      if: timings?.if,
      continueOnError: timings?.["continue-on-error"],
      permissions: timings?.permissions,
      tokenReads: contextReads({ ...timings, steps }),
      restore: step("Restore first-attempt test timing history")?.with,
      download: step("Download first-attempt test timings")?.with,
      compare: step("Compare first-attempt test timings")?.env,
      save: step("Save first-attempt test timing history"),
      unnamed: expectedJobs.filter((name) => !JOB_NAME.test(name)),
    }).toEqual({
      needs: windows.map(([key]) => key),
      if: "${{ !cancelled() && github.repository != 'pingdotgg/t3code' }}",
      continueOnError: true,
      permissions: { contents: "read" },
      tokenReads: [],
      restore: { ...historyCache, "restore-keys": "windows-case-history-v1-" },
      download: { pattern: `${artifact}*`, path: records },
      compare: { [CASE_TIMINGS_ENV]: records, WINDOWS_CASE_TIMINGS_JOBS: expectedJobs.join(",") },
      save: {
        name: "Save first-attempt test timing history",
        if: "steps.compare.outputs.history == 'updated'",
        uses: "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
        with: historyCache,
      },
      unnamed: [],
    });
  });
});
