// @test-input ../.github/workflows/*.yml
// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import type { AppUpdater } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import { describe, expect, it } from "vite-plus/test";

import {
  carryMacosFeed,
  MACOS_POOLS,
  MACOS_STAGE_ARTIFACTS,
  publicConfig,
} from "../.github/scripts/fork-release.cjs";
import { runForkRelease } from "./fork-release.testkit.ts";

const Steps = Schema.Array(
  Schema.Struct({
    id: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    "timeout-minutes": Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    if: Schema.optional(Schema.String),
    "continue-on-error": Schema.optional(Schema.Boolean),
    uses: Schema.optional(Schema.String),
    run: Schema.optional(Schema.String),
    with: Schema.optional(
      Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean, Schema.Number])),
    ),
    env: Schema.optional(
      Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
    ),
  }),
);
const WorkflowJob = Schema.Struct({
  name: Schema.optional(Schema.String),
  "timeout-minutes": Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  if: Schema.optional(Schema.String),
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  steps: Schema.optional(Steps),
  needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  "runs-on": Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean, Schema.Number])),
  ),
});
type WorkflowJob = typeof WorkflowJob.Type;
type Step = (typeof Steps.Type)[number];
const Workflow = Schema.Struct({
  name: Schema.optional(Schema.String),
  on: Schema.optional(
    Schema.Struct({
      push: Schema.optional(
        Schema.NullOr(Schema.Struct({ branches: Schema.optional(Schema.Array(Schema.String)) })),
      ),
      workflow_run: Schema.optional(Schema.Struct({ workflows: Schema.Array(Schema.String) })),
      workflow_dispatch: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            inputs: Schema.optional(
              Schema.Record(
                Schema.String,
                Schema.Struct({
                  type: Schema.String,
                  options: Schema.optional(Schema.Array(Schema.String)),
                }),
              ),
            ),
          }),
        ),
      ),
    }),
  ),
  concurrency: Schema.optional(Schema.Struct({ group: Schema.String })),
  jobs: Schema.Record(Schema.String, WorkflowJob),
});
const decodeWorkflow = Schema.decodeUnknownSync(fromYaml(Workflow));
const decodeAction = Schema.decodeUnknownSync(
  fromYaml(Schema.Struct({ runs: Schema.Struct({ steps: Steps }) })),
);
const workflowSource = (file: string) =>
  NodeFS.readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
const readWorkflow = (file: string) => decodeWorkflow(workflowSource(file));

const runnersOf = (job: WorkflowJob) =>
  [job["runs-on"], job.with?.runner, job.with?.sign_runner, job.with?.verify_runner].filter(
    (runner) => typeof runner === "string",
  );
const isMacosRunner = (runner: string) => runner.includes("macos") || runner.includes("xcode");
// Upstream's workflows ask for its Blacksmith Macs, which the fork does not have.
const isHostedMac = (runner: string) => isMacosRunner(runner) && !runner.startsWith("blacksmith-");

function jobsNeededBy(jobs: Readonly<Record<string, WorkflowJob>>, name: string) {
  const needed = new Set<string>();
  const visit = (job: string) => {
    if (needed.has(job)) return;
    needed.add(job);
    const needs = jobs[job]?.needs ?? [];
    for (const dependency of typeof needs === "string" ? [needs] : needs) visit(dependency);
  };
  visit(name);
  return [...needed];
}

const publishJob = () => readWorkflow("release-fork.yml").jobs.release!;
const isPublishTry = (step: Step) => step.uses?.startsWith("softprops/action-gh-release@") === true;
const waitSeconds = (step: Step) => Number(/^sleep (\d+)$/.exec(step.run?.trim() ?? "")?.[1] ?? 0);

type PublishTry = "succeeds" | "fails" | "publishes, then fails";

const released = { version: "2026.1124.3", sha: "b".repeat(40), repository: "Example/Fork" };
/** A value of the publish job as GitHub fills it in. */
const filledIn = (value: unknown) =>
  String(value)
    .replaceAll("${{ needs.preflight.outputs.version }}", released.version)
    .replaceAll("${{ github.sha }}", released.sha);

/**
 * Runs the command of a step that is one fork-release.cjs command, on a GitHub where the release is, or is not,
 * published. The later steps read only what the step sends to GITHUB_OUTPUT.
 */
const runReleaseCommand = (step: Step, published: boolean) => {
  const [, name, output] =
    /^node \.github\/scripts\/fork-release\.cjs ([\w-]+) "\$VERSION"( >> "\$GITHUB_OUTPUT")?$/.exec(
      step.run ?? "",
    ) ?? [];
  if (name === undefined) return undefined;
  const release = publishJob().steps!.find(isPublishTry)!.with!;
  const tag = filledIn(release.tag_name);
  const api = `repos/${released.repository}`;
  const macBuilds = `${api}/actions/workflows/release-fork-macos.yml`;
  const startMacBuild = `--method POST ${macBuilds}/dispatches -f ref=${tag} -f inputs[version]=${released.version}`;
  const { status, stdout, requests } = runForkRelease(
    [name, filledIn(step.env?.VERSION)],
    {
      ...(published && {
        [`${api}/releases/tags/${tag}`]: {
          tag_name: tag,
          target_commitish: filledIn(release.target_commitish),
        },
        [startMacBuild]: "",
      }),
      [`${macBuilds}/runs?event=workflow_dispatch&head_sha=${released.sha}&per_page=100&page=1`]: {
        total_count: 0,
        workflow_runs: [],
      },
    },
    { GITHUB_REPOSITORY: released.repository, GITHUB_SHA: released.sha },
  );
  return {
    failed: status !== 0,
    outputs: (output === undefined ? "" : stdout)
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => line.split("=") as [string, string]),
    startedMacBuild: requests.includes(startMacBuild),
  };
};

/** Runs the publish job as GitHub would when its publish tries end like this. */
const runPublishJob = (tries: ReadonlyArray<PublishTry>, { published = false } = {}) => {
  const pending = [...tries];
  const values = new Map<string, string>();
  const run = {
    result: "success",
    tries: 0,
    waited: 0,
    published,
    replacedPublishedFiles: false,
    startedMacBuild: false,
  };
  for (const step of publishJob().steps!) {
    const condition = /^steps\.(\w+\.(?:outcome|outputs\.\w+)) == '(\w+)'$/.exec(step.if ?? "");
    if (step.if !== undefined && condition === null)
      throw new Error(`Unhandled condition in the publish job: ${step.if}`);
    // GitHub adds success() to a condition that names no status function.
    const runs =
      run.result === "success" &&
      (condition === null || values.get(condition[1]!) === condition[2]);
    let outcome = runs ? "success" : "skipped";
    if (runs && isPublishTry(step)) {
      const ending = pending.shift() ?? "fails";
      run.tries += 1;
      run.replacedPublishedFiles ||= run.published;
      run.published ||= ending !== "fails";
      if (ending !== "succeeds") outcome = "failure";
    }
    const command = runs ? runReleaseCommand(step, run.published) : undefined;
    if (command?.failed) outcome = "failure";
    if (command?.startedMacBuild) run.startedMacBuild = true;
    if (step.id !== undefined) {
      values.set(`${step.id}.outcome`, outcome);
      for (const [name, value] of command?.outputs ?? [])
        values.set(`${step.id}.outputs.${name}`, value);
    }
    if (!runs) continue;
    run.waited += waitSeconds(step);
    if (outcome === "failure" && step["continue-on-error"] !== true) run.result = "failure";
  }
  return run;
};

const repository = "/GigaZoro/CodeShip/releases";
const releasedFeed = `version: 2026.1113.14
files:
  - url: T3-Code-2026.1113.14-arm64.zip
    sha512: 5P5qmWw/n2k76/mbfQRjuOSyTuOg104yNiBiaMSWDXhZfpEwo0wPxRNtBwv1D11gkBKyIS2m5H38lnH8HRd0IA==
    size: 183206303
  - url: T3-Code-2026.1113.14-arm64.dmg
    sha512: 7VBtAT9DHFq9DAsylJJNWRS+KV1ChW+tXztG/esWzJLn76h9JfFMSM8XLnMklifLj95OdlqfUIOzFaZk3Flw/w==
    size: 190189736
path: T3-Code-2026.1113.14-arm64.zip
sha512: 5P5qmWw/n2k76/mbfQRjuOSyTuOg104yNiBiaMSWDXhZfpEwo0wPxRNtBwv1D11gkBKyIS2m5H38lnH8HRd0IA==
releaseDate: '2026-11-13T21:14:35.428Z'
`;
const macAssets = ["T3-Code-2026.1113.14-arm64.zip", "T3-Code-2026.1113.14-arm64.dmg"];

/** Serves a GitHub repository's releases, newest first, as github.com does. */
class GitHubReleases extends ElectronHttpExecutor {
  readonly files = new Map<string, string>();

  constructor(
    releases: ReadonlyArray<{ readonly tag: string; readonly assets: Record<string, string> }>,
  ) {
    super();
    const entries = releases.map(
      ({ tag }) =>
        `<entry><link rel="alternate" type="text/html" href="https://github.com${repository}/tag/${tag}"/><title>${tag}</title><content>Notes</content></entry>`,
    );
    this.files.set(
      `${repository}.atom`,
      `<feed xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`,
    );
    this.files.set(`${repository}/latest`, JSON.stringify({ tag_name: releases[0]?.tag }));
    for (const { tag, assets } of releases) {
      for (const [name, body] of Object.entries(assets)) {
        this.files.set(`${repository}/download/${tag}/${name}`, body);
      }
    }
  }

  override request(
    options: Parameters<ElectronHttpExecutor["request"]>[0],
  ): Promise<string | null> {
    const body = this.files.get(String(options.path));
    return body === undefined
      ? Promise.reject(new Error(`404 Not Found: ${options.path}`))
      : Promise.resolve(body);
  }
}

/** What a stable Mac build of the app sees when it checks for updates. */
const checkFromMac = async (releases: GitHubReleases) => {
  const updater = { allowPrerelease: false, channel: "latest", fullChangelog: false };
  const provider = new GitHubProvider(
    { provider: "github", owner: "GigaZoro", repo: "CodeShip" },
    updater satisfies Partial<AppUpdater> as AppUpdater,
    { isUseMultipleRangeRequest: false, platform: "darwin", executor: releases },
  );
  const update = await provider.getLatestVersion();
  return {
    version: update.version,
    downloads: provider.resolveFiles(update).map(({ url }) => url),
  };
};

describe("fork release", () => {
  it("launches the signed app without depending on the disabled Node inspector", () => {
    const smokeCheck = NodeFS.readFileSync(
      new URL("./smoke-desktop-app.ts", import.meta.url),
      "utf8",
    );
    expect(smokeCheck).not.toContain("_electron");
    expect(smokeCheck).toContain("chromium.connectOverCDP");
  });

  it("publishes Windows and Linux without waiting for a macOS runner", () => {
    const release = readWorkflow("release-fork.yml");
    const publishedAfter = jobsNeededBy(release.jobs, "release");
    expect(publishedAfter).toContain("desktop_win_x64");
    for (const job of publishedAfter) {
      expect(runnersOf(release.jobs[job]!).filter(isMacosRunner), job).toEqual([]);
    }

    const macos = readWorkflow("release-fork-macos.yml");
    // A shared group would hold the next release behind a macOS run waiting for a runner.
    expect(macos.concurrency?.group).not.toBe(release.concurrency?.group);
  });

  it("checks out the release note fragments wherever it checks out the release notes", () => {
    const checkouts = Object.values(readWorkflow("release-fork.yml").jobs)
      .flatMap((job) => job.steps ?? [])
      .map((step) => String(step.with?.["sparse-checkout"] ?? "").split("\n"))
      .filter((patterns) => patterns.includes("/docs/release-notes.md"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const patterns of checkouts) expect(patterns).toContain("/docs/release-notes.d/");
  });

  it("stages the native metadata package built for each released server", () => {
    const release = readWorkflow("release-fork.yml");
    const mac = readWorkflow("release-fork-macos-build.yml");
    for (const [workflow, packager, builder, target] of [
      [release, "desktop_linux_x64", "metadata_linux", "x86_64-unknown-linux-musl"],
      [release, "desktop_win_x64", "metadata_windows", "x86_64-pc-windows-msvc"],
      [mac, "desktop_mac_arm64", "metadata_mac", "aarch64-apple-darwin"],
    ] as const) {
      expect(jobsNeededBy(workflow.jobs, packager)).toContain(builder);
      expect(workflow.jobs[builder]?.with?.target).toBe(target);
      expect(workflow.jobs[packager]?.with?.codex_metadata_key).toBe(
        `\${{ needs.${builder}.outputs.cache_key }}`,
      );
    }
  });

  it("shares one metadata archive across runner images of a target", () => {
    const source = workflowSource("release-codex-metadata.yml");
    const keyLine = source.split("\n").find((line) => line.includes('echo "key=codex-metadata-'));
    expect(keyLine).toBeDefined();
    expect(keyLine).not.toMatch(/IMAGE|inputs\.runner/);
  });

  it("builds the Linux metadata runtime where musl links working static binaries", () => {
    // Ubuntu 22.04's musl 1.2.2 links Rust 1.99 binaries that crash on start; 24.04's musl
    // 1.2.4 works. The build's own musl check stops an older musl before cargo runs.
    const release = readWorkflow("release-fork.yml");
    expect(release.jobs.metadata_linux?.with?.runner).toBe("ubuntu-24.04");
  });

  it("treats only a run on the default branch as main's release run", () => {
    const release = readWorkflow("release-fork.yml");
    expect(release.concurrency?.group).toContain("github.ref");

    const retry = workflowSource("release-fork-retry.yml");
    expect(retry).toContain(
      "github.event.workflow_run.head_branch == github.event.repository.default_branch",
    );
    const listings = retry.match(/gh run list[^\n]*\\\n[^\n]*/g) ?? [];
    expect(listings).toHaveLength(1);
    for (const listing of listings.filter((line) => line.includes("release-fork.yml"))) {
      expect(listing).toContain('--branch "$DEFAULT_BRANCH"');
    }
    expect(retry).toContain("activity?ref=refs/heads/$DEFAULT_BRANCH");
  });

  it("restarts every push run on main that can end without a hosted Mac", () => {
    const needMac = NodeFS.readdirSync(new URL("../.github/workflows/", import.meta.url))
      .filter((file) => file.endsWith(".yml"))
      .map(readWorkflow)
      .filter(({ on }) => on?.push?.branches?.includes("main"))
      .filter(({ jobs }) => Object.values(jobs).flatMap(runnersOf).some(isHostedMac))
      .map(({ name }) => name);
    expect(needMac).toContain("Cache fork Codex for macOS");

    const { on, jobs } = readWorkflow("release-fork-retry.yml");
    expect(on!.workflow_run!.workflows).toEqual(expect.arrayContaining(needMac));
    // A name in the job's own condition would leave a watched workflow without its restart.
    expect(jobs.retry!.if).not.toContain("workflow_run.name");
  });

  it("sends every GitHub request of a release through the script that repeats it", () => {
    const steps = Object.values(readWorkflow("release-fork.yml").jobs).flatMap(
      (job) => job.steps ?? [],
    );
    for (const { run = "" } of steps) expect(run).not.toMatch(/(?<![\w-])(?:gh|curl) /);
    const asking = steps.filter((step) =>
      /fork-release\.cjs (?!public-config)/.test(step.run ?? ""),
    );
    expect(asking.filter((step) => step.run!.includes("fork-release.cjs read "))).not.toEqual([]);
    for (const step of asking) expect(step.env?.GH_TOKEN, step.name).toBe("${{ github.token }}");
  });

  it("publishes the macOS feed that it carries from the latest release", () => {
    const carried = publishJob().steps!.flatMap(
      (step) => /fork-release\.cjs carry-macos-feed (\S+)/.exec(step.run ?? "")?.[1] ?? [],
    );
    expect(carried).toEqual(["release-assets/latest-mac.yml"]);
    const files = String(publishJob().steps!.find(isPublishTry)!.with!.files).split("\n");
    expect(files).toContain("release-assets/*.yml");
  });

  it("pins the publishing action to one commit and names its version", () => {
    const pins = workflowSource("release-fork.yml").match(/uses: softprops\/action-gh-release@.*/g);
    expect(new Set(pins).size).toBe(1);
    expect(pins![0]).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("publishes once when GitHub accepts the release", () => {
    expect(runPublishJob(["succeeds"])).toEqual({
      result: "success",
      tries: 1,
      waited: 0,
      published: true,
      replacedPublishedFiles: false,
      startedMacBuild: true,
    });
  });

  it("waits and publishes again when the first try fails", () => {
    const run = runPublishJob(["fails", "succeeds"]);
    expect(run).toMatchObject({ result: "success", tries: 2, startedMacBuild: true });
    expect(run.waited).toBeGreaterThanOrEqual(60);
  });

  it("fails the release and starts no macOS build when every try fails", () => {
    expect(runPublishJob([])).toMatchObject({
      result: "failure",
      tries: 2,
      startedMacBuild: false,
    });
  });

  it("leaves a published release alone, whichever try or run published it", () => {
    const finished = { result: "success", replacedPublishedFiles: false, startedMacBuild: true };
    expect(runPublishJob(["publishes, then fails"])).toMatchObject({ ...finished, tries: 1 });
    expect(runPublishJob([], { published: true })).toMatchObject({ ...finished, tries: 0 });
  });

  it("gives the second try the first one's inputs", () => {
    const [first, second, ...others] = publishJob().steps!.filter(isPublishTry);
    expect(others).toEqual([]);
    expect(first?.with?.tag_name).toBe("v${{ needs.preflight.outputs.version }}");
    expect(second?.with).toEqual(first?.with);
  });

  it("ends a stalled try in time for the second one", () => {
    // The slowest of 53 releases took these seconds to publish, and to get there.
    const slowest = { publish: 457, preparation: 130 };
    const limits = publishJob()
      .steps!.filter(isPublishTry)
      .map((step) => Number(step["timeout-minutes"]) * 60);
    expect(limits).toHaveLength(2);
    for (const limit of limits) expect(limit).toBeGreaterThan(slowest.publish * 1.25);
    const publishing = limits.reduce((sum, limit) => sum + limit, runPublishJob([]).waited);
    expect(Number(publishJob()["timeout-minutes"]) * 60).toBeGreaterThan(
      slowest.preparation + publishing,
    );
  });

  it("recovers a failed macOS build from the build itself", () => {
    const { jobs } = readWorkflow("release-fork-macos.yml");
    const recover = jobs.recover!;
    expect(recover.needs).toBe("attach");
    expect(new Set(jobsNeededBy(jobs, "recover"))).toEqual(new Set(Object.keys(jobs)));
    // Attach is skipped when the build failed, and a manual cancel must not start a new run.
    expect(recover.if).toContain("!cancelled()");
    expect(recover.if).toContain("needs.attach.result != 'success'");
    expect(recover["runs-on"]).toBe("ubuntu-24.04");
    expect(recover.permissions?.actions).toBe("write");
    const step = recover.steps!.find((candidate) => candidate.run?.includes("recover-macos"))!;
    expect(step.run).toBe("node .github/scripts/fork-release.cjs recover-macos");
    expect(step.env?.RUN_ID).toBe("${{ github.run_id }}");
    // actions/checkout persist-credentials:false fails on .repos gitlinks missing from .gitmodules.
    const retry = readWorkflow("release-fork-retry.yml");
    for (const job of [jobs.build!, recover, retry.jobs["catch-up-macos"]!]) {
      expect(job.steps!.some((candidate) => candidate.uses?.startsWith("actions/checkout"))).toBe(
        false,
      );
      expect(
        job.steps!.some((candidate) =>
          candidate.run?.includes("contents/.github/scripts/fork-release.cjs"),
        ),
      ).toBe(true);
    }
  });

  it("reports consecutive Mac release failures even when scheduled recovery fails", () => {
    const job = readWorkflow("release-fork-retry.yml").jobs["catch-up-macos"]!;
    const alert = job.steps!.find((step) => step.run?.includes("alert-macos-failures"));
    expect(job.if).toContain("github.event_name == 'schedule'");
    expect(alert?.if).toBe("always()");
    expect(job.permissions?.checks).toBe("read");
  });

  it("starts each macOS build in a run of its own and stops the ones it leaves behind", () => {
    const { jobs, on, concurrency } = readWorkflow("release-fork-macos.yml");
    const build = readWorkflow("release-fork-macos-build.yml");
    // One group would let a waiting request hold back the others.
    expect(build.concurrency).toBeUndefined();
    // GitHub fails a run that has a job without a runner, so the release run asks for no Mac.
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.uses, name).toBeUndefined();
      expect(runnersOf(job), name).toEqual(["ubuntu-24.04"]);
    }
    expect(concurrency?.group).toBe("release-fork-macos");
    expect(Object.keys(on!.workflow_dispatch!.inputs!)).toEqual(["version"]);

    const [start, stop] = jobs.build!.steps!.filter((step) =>
      step.run?.startsWith("node .github/scripts/fork-release.cjs"),
    );
    expect(start?.run).toBe(
      'node .github/scripts/fork-release.cjs build-macos "$VERSION" >> "$GITHUB_OUTPUT"',
    );
    expect(stop?.run).toBe("node .github/scripts/fork-release.cjs cancel-macos-builds");
    expect(stop?.if).toBe("always()");
    expect(stop?.["continue-on-error"]).toBe(true);
    expect(jobs.build!.permissions).toEqual({ actions: "write", contents: "read" });

    const download = jobs.attach!.steps!.find((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    expect(jobs.attach!.needs).toBe("build");
    expect(download?.with?.["run-id"]).toBe("${{ needs.build.outputs.build_run }}");
    expect(download?.with?.name).toBe(MACOS_STAGE_ARTIFACTS.verify);
  });

  it("asks different ARM64 images for a Mac and signs on Intel ones", () => {
    const { jobs, on } = readWorkflow("release-fork-macos-build.yml");
    const images = MACOS_POOLS.map(({ runner }) => runner);
    expect(new Set(images).size).toBe(images.length);
    expect(images.filter((image) => image.endsWith("-intel"))).toEqual([]);
    for (const { signRunner } of MACOS_POOLS) expect(signRunner).toMatch(/^macos-.*-intel$/);
    for (const job of [jobs.metadata_mac!, jobs.desktop_mac_arm64!])
      expect(job.with?.runner).toBe("${{ inputs.runner }}");
    expect(jobs.desktop_mac_arm64!.with?.sign_runner).toBe("${{ inputs.sign_runner }}");
    // Recovery finds builds and their jobs by these names.
    expect(workflowSource("release-fork-macos-build.yml")).toContain(
      "run-name: Release (fork) macOS build v${{ inputs.version }} on ${{ inputs.runner }}\n",
    );
    expect(jobs.desktop_mac_arm64!.name).toBe("Desktop macOS arm64");
    const inputs = on!.workflow_dispatch!.inputs!;
    expect(Object.keys(inputs)).toEqual(["version", "runner", "sign_runner"]);
    // GitHub refuses a value outside a choice, so no caller can send a job to another machine.
    expect(inputs.runner).toMatchObject({ type: "choice", options: images });
    expect(inputs.sign_runner).toMatchObject({
      type: "choice",
      options: [...new Set(MACOS_POOLS.map(({ signRunner }) => signRunner))],
    });
  });

  it("signs only what the published release leads to", () => {
    expect(workflowSource("release-fork.yml")).toContain("<!-- codeship-publisher-run: %s -->");
    const { jobs } = readWorkflow("release-fork-macos-build.yml");
    const steps = jobs.preflight!.steps!;
    const stage = steps.find((step) => step.run?.includes("macos-stage"));
    expect(stage?.run).toBe(
      'node .github/scripts/fork-release.cjs macos-stage "$VERSION" >> "$GITHUB_OUTPUT"',
    );
    const transfers = steps.filter((step) => /-artifact@/.test(step.uses ?? ""));
    expect(transfers.map((step) => step.with?.name)).toEqual([
      "${{ steps.stage.outputs.artifact }}",
      "${{ steps.stage.outputs.artifact }}",
    ]);
    expect(transfers[0]?.with?.["run-id"]).toBe("${{ steps.stage.outputs.source_run }}");
    expect(jobsNeededBy(jobs, "desktop_mac_arm64")).toContain("preflight");
    for (const job of [jobs.metadata_mac!, jobs.desktop_mac_arm64!])
      expect(job.with?.ref).toBe("${{ github.sha }}");
    expect(jobs.desktop_mac_arm64!.with?.start_stage).toBe(
      "${{ needs.preflight.outputs.start_stage }}",
    );
    expect(workflowSource("release-fork-macos.yml")).toMatch(/^run-name:.*github\.ref_type/m);
  });

  it("allows for runner queues, polling and the full launch check after signing", () => {
    const mac = readWorkflow("release-fork-macos-build.yml").jobs.desktop_mac_arm64!;
    const {
      build_and_verify: paired,
      stage_ready: observer,
      verify,
    } = readWorkflow("release-desktop.yml").jobs;
    const wait = paired!.steps!.find((step) => step.name === "Wait for signing")!;
    const buildOrSign = Number(mac.with?.timeout_minutes);
    const queueAndPoll = 15 + 1;
    expect(observer!["timeout-minutes"]).toBeGreaterThanOrEqual(buildOrSign + queueAndPoll);
    expect(wait["timeout-minutes"]).toBeGreaterThanOrEqual(buildOrSign + queueAndPoll);
    expect(paired!["timeout-minutes"]).toBeGreaterThanOrEqual(
      buildOrSign + Number(wait["timeout-minutes"]) + Number(verify!["timeout-minutes"]),
    );
  });

  it("matches fork-release macOS stage artifacts against what release-desktop.yml uploads and downloads", () => {
    const macInputs = readWorkflow("release-fork-macos-build.yml").jobs.desktop_mac_arm64!.with!;
    const desktop = readWorkflow("release-desktop.yml");
    const evaluateDesktopCondition = (condition: string | undefined): boolean => {
      if (!condition) return true;
      const normalized = condition.replaceAll(/\s+/g, " ").trim();
      if (normalized === "failure() && inputs.start_stage == 'build-verify'") return false;
      const vars: Record<string, boolean | string> = {
        "inputs.launch_check": Boolean(macInputs.launch_check),
        "inputs.cli_archive": Boolean(macInputs.cli_archive),
        "inputs.verify_runner": String(macInputs.verify_runner ?? ""),
        "inputs.platform": String(macInputs.platform ?? ""),
      };
      if (normalized === "inputs.launch_check") return Boolean(vars["inputs.launch_check"]);
      if (normalized === "inputs.cli_archive") return Boolean(vars["inputs.cli_archive"]);
      if (normalized === "inputs.verify_runner != ''") return vars["inputs.verify_runner"] !== "";
      if (normalized === "inputs.verify_runner != '' || inputs.cli_archive") {
        return vars["inputs.verify_runner"] !== "" || Boolean(vars["inputs.cli_archive"]);
      }
      if (normalized === "inputs.cli_archive && inputs.platform == 'linux'") {
        return Boolean(vars["inputs.cli_archive"]) && vars["inputs.platform"] === "linux";
      }
      if (
        normalized ===
        "inputs.cli_archive && inputs.platform != 'linux' && inputs.platform != 'mac'"
      ) {
        return (
          Boolean(vars["inputs.cli_archive"]) &&
          vars["inputs.platform"] !== "linux" &&
          vars["inputs.platform"] !== "mac"
        );
      }
      if (normalized === "inputs.cli_archive && inputs.platform == 'mac'") {
        return Boolean(vars["inputs.cli_archive"]) && vars["inputs.platform"] === "mac";
      }
      if (normalized === "failure() && inputs.launch_check") return false;
      throw new Error(`Unhandled artifact condition in release-desktop.yml: ${normalized}`);
    };
    const resolveArtifactName = (template: string) =>
      template
        .replaceAll("${{ inputs.platform }}", String(macInputs.platform))
        .replaceAll("${{ inputs.arch }}", String(macInputs.arch))
        .replaceAll("${{ inputs.resource_key }}", String(macInputs.resource_key));
    const artifactsFor = (jobName: "build" | "sign" | "verify", actionPrefix: string) =>
      (desktop.jobs[jobName]?.steps ?? [])
        .filter((step) => step.uses?.startsWith(actionPrefix) && evaluateDesktopCondition(step.if))
        .map((step) => resolveArtifactName(String(step.with?.name ?? "")))
        .filter((name) => name !== "release-dependency-verification");

    const buildUploads = artifactsFor("build", "actions/upload-artifact@");
    const signDownloads = artifactsFor("sign", "actions/download-artifact@");
    const signUploads = artifactsFor("sign", "actions/upload-artifact@");
    const verifyDownloads = artifactsFor("verify", "actions/download-artifact@");

    expect([MACOS_STAGE_ARTIFACTS.sign]).toEqual(signDownloads);
    for (const name of signDownloads) expect(buildUploads).toContain(name);
    expect([MACOS_STAGE_ARTIFACTS.verify]).toEqual(verifyDownloads);
    for (const name of verifyDownloads) expect(signUploads).toContain(name);
  });

  it("populates the Mac package cache on main using the release tag's native recipe", () => {
    const producerFile = "cache-fork-codex-macos.yml";
    const producer = readWorkflow(producerFile);
    const tag = readWorkflow("release-fork-macos-build.yml");
    const warm = producer.jobs.metadata_mac!;
    const tagged = tag.jobs.metadata_mac!;
    expect(workflowSource(producerFile)).toContain("push:\n    branches: [main]");
    expect(warm.uses).toBe(tagged.uses);
    expect(warm.with).toEqual({ ...tagged.with, ref: "${{ github.sha }}", runner: "macos-26" });
    expect(producer.concurrency?.group).not.toBe(
      readWorkflow("release-fork.yml").concurrency?.group,
    );
  });

  it("serves Macs the previous build until the macOS app is attached", async () => {
    const previous = {
      tag: "v2026.1113.14",
      assets: {
        "latest-mac.yml": releasedFeed,
        ...Object.fromEntries(macAssets.map((name) => [name, name])),
      },
    };

    await expect(
      checkFromMac(new GitHubReleases([{ tag: "v2026.1113.15", assets: {} }, previous])),
    ).rejects.toThrow("latest-mac.yml");

    const carried = carryMacosFeed(releasedFeed, "v2026.1113.14");
    const newer = { tag: "v2026.1113.15", assets: { "latest-mac.yml": carried } };
    // The release after it carries the carried feed again before its own app lands.
    const newest = {
      tag: "v2026.1113.16",
      assets: { "latest-mac.yml": carryMacosFeed(carried, "v2026.1113.15") },
    };
    for (const releases of [
      [newer, previous],
      [newest, newer, previous],
    ]) {
      const server = new GitHubReleases(releases);
      const update = await checkFromMac(server);
      expect(update.version).toBe("2026.1113.14");
      expect(update.downloads.map((url) => url.pathname)).toEqual(
        macAssets.map((name) => `${repository}/download/v2026.1113.14/${name}`),
      );
      for (const url of update.downloads) expect(server.files.has(url.pathname)).toBe(true);
    }
  });

  it("stages the hidden web asset manifest before uploading the JS bundle", () => {
    const bundleUses = readWorkflow("release-fork.yml").jobs.bundle?.steps?.map(
      (step) => step.uses,
    );
    expect(bundleUses).toContain("./.github/actions/build-js-bundle");
    const bundleSteps = decodeAction(
      NodeFS.readFileSync(
        new URL("../.github/actions/build-js-bundle/action.yml", import.meta.url),
        "utf8",
      ),
    ).runs.steps;
    const buildIndex = bundleSteps.findIndex((step) => step.run?.includes("vp run build:desktop"));
    const stageIndex = bundleSteps.findIndex(
      (step) =>
        step.run?.includes("apps/server/dist/client/.vite/manifest.json") &&
        step.run?.includes("apps/server/dist/client/vite-manifest.release.json"),
    );
    const uploadIndex = bundleSteps.findIndex((step) => step.with?.name === "js-bundle");

    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(stageIndex).toBeGreaterThan(buildIndex);
    expect(uploadIndex).toBeGreaterThan(stageIndex);
  });

  it("reads only plain public T3 Connect values", () => {
    expect(publicConfig("T3CODE_RELAY_URL=wss://relay.example.com/ws\n")).toContain(
      "relay_url=wss://relay.example.com/ws",
    );
    expect(() => publicConfig("T3CODE_RELAY_URL=$(curl evil)\n")).toThrow(
      "T3CODE_RELAY_URL is malformed",
    );
  });
});
