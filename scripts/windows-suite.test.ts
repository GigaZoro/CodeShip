// @effect-diagnostics nodeBuiltinImport:off - Compares the workflow with the packages on disk.
// @test-input ../.github/workflows/windows-suite-fork.yml
// @test-input ../pnpm-workspace.yaml
// @test-input ../**/package.json
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { runCommands, SUITE_PARTS } from "./windows-suite.ts";

const WORKFLOW = NodeFS.readFileSync(
  new URL("../.github/workflows/windows-suite-fork.yml", import.meta.url),
  "utf8",
);
const Keys = Schema.Record(Schema.String, Schema.Unknown);
const decodeWorkflow = Schema.decodeSync(
  fromYaml(
    Schema.StructWithRest(
      Schema.Struct({
        jobs: Schema.Record(
          Schema.String,
          Schema.StructWithRest(Schema.Struct({ steps: Schema.Array(Keys) }), [Keys]),
        ),
      }),
      [Keys],
    ),
  ),
);
const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);
const scriptsOf = (dir: string) =>
  decodeManifest(NodeFS.readFileSync(new URL(`../${dir}/package.json`, import.meta.url), "utf8"))
    .scripts ?? {};

// These cannot leave a test out of a green run or run it twice.
const IRRELEVANT = new Set(["name", "permissions", "concurrency", "timeout-minutes"]);
const relevant = (values: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(Object.entries(values).filter(([key]) => !IRRELEVANT.has(key)));

const SETUP_ACTIONS = new Set([
  "actions/cache",
  "actions/checkout",
  "actions/upload-artifact",
  "voidzero-dev/setup-vp",
]);
const SETUP_COMMANDS: ReadonlyArray<readonly [shell: string | undefined, command: string]> = [
  ["pwsh", "./.github/scripts/windows-stall-sampler.ps1 -Mode Start"],
  ["pwsh", '"path=$(vp pm cache dir)" >> $env:GITHUB_OUTPUT'],
  [undefined, "vp install"],
  [undefined, "node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium"],
  [undefined, "node apps/web/node_modules/playwright/cli.js install --only-shell chromium"],
  [undefined, 'vp run --filter "@t3tools/desktop" ensure:electron'],
  [
    "node {0}",
    [
      'const fs = require("node:fs");',
      'const { join } = require("node:path");',
      'const { TEST_STEP_PREFIX, TEST_GROUP_PREFIX } = require(join(process.cwd(), "scripts/lib/cached-tests.ts"));',
      'const step = fs.mkdtempSync(join(require("node:os").tmpdir(), TEST_STEP_PREFIX));',
      "const dir = fs.mkdtempSync(join(step, TEST_GROUP_PREFIX));",
      "fs.appendFileSync(process.env.GITHUB_ENV, `TEMP=${dir}\\nTMP=${dir}\\nTMPDIR=${dir}\\n`);",
    ].join("\n"),
  ],
  [
    "pwsh",
    [
      "node .github/scripts/windows-stall-report.cjs",
      "./.github/scripts/windows-stall-sampler.ps1 -Mode Diagnostics",
    ].join("\n"),
  ],
];
/** Whether a step is one of those around the tests. One with any other command counts as a test step. */
const isSetup = ({ uses, shell, run }: Readonly<Record<string, unknown>>) =>
  run === undefined
    ? SETUP_ACTIONS.has(String(uses).replace(/@[^@]*$/, ""))
    : SETUP_COMMANDS.some((known) => known[0] === shell && known[1] === String(run).trimEnd());

/** Every step but the setup, under any name, with each setting that decides what it runs. */
const testPlan = (text: string) => {
  const workflow = decodeWorkflow(text);
  return {
    ...relevant(workflow),
    jobs: Object.fromEntries(
      Object.entries(workflow.jobs).map(([id, job]) => [
        id,
        {
          ...relevant(job),
          steps: job.steps.filter((step) => !isSetup(step)).map(relevant),
        },
      ]),
    ),
  };
};

const WINDOWS_JOB = { if: "github.repository != 'pingdotgg/t3code'", "runs-on": "windows-2025" };

describe("the full Windows suite", () => {
  it("starts the server, web and upgrade tests and each part of the rest once", () => {
    assert.deepStrictEqual<unknown>(testPlan(WORKFLOW), {
      on: { push: { branches: ["main"] }, workflow_dispatch: null },
      jobs: {
        server: {
          ...WINDOWS_JOB,
          strategy: { "fail-fast": false, matrix: { shard: [1, 2, 3, 4, 5, 6, 7, 8] } },
          steps: [
            {
              "working-directory": "apps/server",
              run: "vp test run --shard ${{ matrix.shard }}/${{ strategy.job-total }}",
            },
          ],
        },
        // The one server test the shards leave out.
        upgrade: {
          ...WINDOWS_JOB,
          steps: [
            {
              "working-directory": "apps/server",
              env: {
                T3CODE_UPGRADE_CHAOS: "1",
                T3CODE_UPGRADE_CHAOS_ARTIFACTS: "${{ runner.temp }}/upgrade-chaos",
              },
              run: "vp test run",
            },
          ],
        },
        web: { ...WINDOWS_JOB, steps: [{ run: "vp run --filter @t3tools/web test" }] },
        packages: {
          ...WINDOWS_JOB,
          strategy: { "fail-fast": false, matrix: { part: [...SUITE_PARTS.keys()] } },
          steps: [{ run: 'node scripts/windows-suite.ts "${{ matrix.part }}"' }],
        },
      },
    });
    // The shards start the server's tests without its script.
    assert.strictEqual(scriptsOf("apps/server").test, "vp test run");
  });

  const PART_STEP = '        run: node scripts/windows-suite.ts "${{ matrix.part }}"\n';
  const WEB_STEP = "        run: vp run --filter @t3tools/web test\n";
  it.each([
    [
      "a part whose step is skipped",
      PART_STEP,
      `        if: matrix.part != 'Workflow scripts'\n${PART_STEP}`,
    ],
    [
      "a part that a second step starts again",
      WEB_STEP,
      `${WEB_STEP}      - name: Once more\n        run: node scripts/windows-suite.ts Scripts\n`,
    ],
    [
      "a proof that a second step runs by its file",
      WEB_STEP,
      `${WEB_STEP}      - name: Repeat\n        working-directory: scripts\n        run: node prove-family-release.ts\n`,
    ],
    [
      "a package's tests that a second step starts with npm",
      WEB_STEP,
      `${WEB_STEP}      - name: Repeat\n        working-directory: packages/shared\n        run: npm t\n`,
    ],
    [
      "tests that an action starts",
      WEB_STEP,
      `${WEB_STEP}      - uses: ./.github/actions/repeat\n`,
    ],
    [
      "tests added to a setup step",
      "        run: node apps/web/node_modules/playwright/cli.js install --only-shell chromium\n",
      "        run: |\n          node apps/web/node_modules/playwright/cli.js install --only-shell chromium\n          npm t\n",
    ],
    ["the upgrade test switched off", 'T3CODE_UPGRADE_CHAOS: "1"', 'T3CODE_UPGRADE_CHAOS: "0"'],
    ["a failure that stays green", PART_STEP, `        continue-on-error: true\n${PART_STEP}`],
    ["a part left out of the matrix", "part: [Other packages, Scripts,", "part: [Other packages,"],
    [
      "a part the matrix excludes",
      "        part: [",
      "        exclude: [{ part: Scripts }]\n        part: [",
    ],
    ["a setting for every job", "\njobs:\n", '\nenv:\n  T3CODE_UPGRADE_CHAOS: "1"\njobs:\n'],
  ])("sees %s", (_, before, after) => {
    assert.strictEqual(WORKFLOW.split(before).length, 2);
    assert.notDeepEqual(testPlan(WORKFLOW.replace(before, () => after)), testPlan(WORKFLOW));
  });

  it("has each package's tests, each proof and the tests outside the packages in one part", () => {
    const onDisk = readWorkspace().flatMap(({ dir }) =>
      Object.keys(scriptsOf(dir))
        .filter((script) => script === "test" || script.startsWith("prove:"))
        .map((script) => `${dir}: vp run ${script}`),
    );
    const inParts = Array.from(SUITE_PARTS.values())
      .flat()
      .map(([folder, ...command]) => `${folder}: ${command.join(" ")}`);
    assert.deepStrictEqual(
      ["apps/server: vp run test", "apps/web: vp run test", ...inParts].toSorted(),
      [
        ...onDisk,
        ".: vp test run --project root integration/",
        ".: node --test .github/scripts/*.test.cjs",
      ].toSorted(),
    );
  });
});

it.layer(NodeServices.layer)("a part of the Windows suite", (it) => {
  const exit = (code: number, folder: string) =>
    [folder, "node", "-e", `process.exit(${code})`] as const;

  it.effect("runs every command and fails with each one that failed", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        runCommands([
          exit(3, "scripts"),
          exit(0, "docs"),
          exit(4, "apps"),
          exit(0, "no-such-folder"),
        ]),
      );
      assert.strictEqual(
        error.message,
        "Failed: node -e process.exit(3) (in scripts), node -e process.exit(4) (in apps), node -e process.exit(0) (in no-such-folder)",
      );
      yield* runCommands([exit(0, "docs")]);
    }),
  );
});
