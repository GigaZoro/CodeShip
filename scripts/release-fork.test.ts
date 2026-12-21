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
  MACOS_STAGE_ARTIFACTS,
  publicConfig,
  selectMacosRunners,
} from "../.github/scripts/fork-release.cjs";

const Steps = Schema.Array(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    "timeout-minutes": Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    if: Schema.optional(Schema.String),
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
const Workflow = Schema.Struct({
  on: Schema.optional(
    Schema.Struct({
      workflow_dispatch: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            inputs: Schema.optional(
              Schema.Struct({
                macos_run: Schema.optional(
                  Schema.Struct({ required: Schema.Boolean, type: Schema.String }),
                ),
                runner: Schema.optional(
                  Schema.Struct({ default: Schema.String, options: Schema.Array(Schema.String) }),
                ),
                sign_runner: Schema.optional(
                  Schema.Struct({ default: Schema.String, options: Schema.Array(Schema.String) }),
                ),
              }),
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
    const mac = readWorkflow("release-fork-macos.yml");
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

  it("dispatches the macOS build against the published tag after the default branch advances", () => {
    const commands = workflowSource("release-fork.yml")
      .split("\n")
      .filter((line) => line.includes("gh workflow run release-fork-macos.yml "));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('--ref "v$VERSION"');
    expect(workflowSource("release-fork-macos.yml")).toContain('"$GITHUB_SHA" != "$sha"');
  });

  it("recovers a failed macOS build from the build itself", () => {
    const { jobs } = readWorkflow("release-fork-macos.yml");
    const recover = jobs.recover!;
    expect(jobs.attach?.if).toBe("needs.desktop_mac_arm64.outputs.launch_result == 'success'");
    expect(recover.needs).toBe("attach");
    expect(new Set(jobsNeededBy(jobs, "recover"))).toEqual(new Set(Object.keys(jobs)));
    expect(recover.if).toContain("always()");
    // In run 46987408853 the called build was cancelled and the direct attach job was skipped.
    expect(recover.if).toContain("needs.attach.result != 'success'");
    expect(recover.if).not.toContain("needs.*.result");
    expect(recover["runs-on"]).toBe("ubuntu-24.04");
    expect(recover.permissions?.actions).toBe("write");
    const step = recover.steps!.find((candidate) => candidate.run?.includes("recover-macos"))!;
    expect(step.run).toBe("node .github/scripts/fork-release.cjs recover-macos");
    expect(step.env?.RUN_ID).toBe("${{ github.run_id }}");
    expect(step.env?.RUN_ATTEMPT).toBe("${{ github.run_attempt }}");
    // actions/checkout persist-credentials:false fails on .repos gitlinks missing from .gitmodules.
    const retry = readWorkflow("release-fork-retry.yml");
    for (const job of [recover, retry.jobs["catch-up-macos"]!]) {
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
    expect(alert?.if).toBe("always() && github.event_name == 'schedule'");
  });

  it("waits for the dispatched macOS run to finish before retrying its failed jobs", () => {
    const retry = readWorkflow("release-fork-retry.yml");
    const job = retry.jobs["catch-up-macos"]!;
    expect(retry.on?.workflow_dispatch?.inputs?.macos_run).toEqual({
      required: true,
      type: "string",
    });
    expect(job.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(job.if).toContain("github.event.repository.default_branch");
    const steps = job.steps!;
    const wait = steps.findIndex((step) => step.env?.MACOS_RUN === "${{ inputs.macos_run }}");
    const recover = steps.findIndex((step) => step.run?.endsWith(" recover-macos"));
    expect(wait).toBeGreaterThanOrEqual(0);
    expect(recover).toBeGreaterThan(wait);
    expect(steps[wait]?.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(steps[wait]?.run).toContain('--jq .status)" == completed');
  });

  it("recovers a Mac build only from a dispatch on its published tag", () => {
    const retry = workflowSource("release-fork-retry.yml");
    const preflight = workflowSource("release-fork-macos.yml");
    expect(workflowSource("release-fork.yml")).toContain("<!-- codeship-publisher-run: %s -->");
    expect(preflight).toContain("run-id: ${{ steps.bundle.outputs.run_id }}");
    expect(preflight).not.toContain("${{ inputs.bundle_run }}");
    expect(retry).toContain("node .github/scripts/fork-release.cjs recover-macos\n");
    expect(preflight).toContain(
      "name: Download JS bundle from publisher ${{ steps.bundle.outputs.run_id }}",
    );
    expect(preflight).toContain('fork-release.cjs macos-stage "$TAG" "$SHA"');
    expect(preflight).toContain(
      "name: Download staged macOS build for publisher ${{ steps.bundle.outputs.run_id }}",
    );
    expect(preflight).toContain(
      "name: Download signed macOS build for publisher ${{ steps.bundle.outputs.run_id }}",
    );
    expect(readWorkflow("release-fork-macos.yml").jobs.desktop_mac_arm64?.with?.start_stage).toBe(
      "${{ needs.runners.outputs.start_stage }}",
    );
    expect(workflowSource("release-fork-macos.yml")).toMatch(/^run-name:.*github\.ref_type/m);
  });

  it("allows for runner queues, polling and the full launch check after signing", () => {
    const mac = readWorkflow("release-fork-macos.yml").jobs.desktop_mac_arm64!;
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
    const macInputs = readWorkflow("release-fork-macos.yml").jobs.desktop_mac_arm64!.with!;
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

    expect(MACOS_STAGE_ARTIFACTS["Desktop macOS arm64 / Sign macOS arm64"]).toEqual(signDownloads);
    for (const name of signDownloads) expect(buildUploads).toContain(name);
    expect(MACOS_STAGE_ARTIFACTS["Desktop macOS arm64 / Verify"]).toEqual(verifyDownloads);
    for (const name of verifyDownloads) expect(signUploads).toContain(name);
  });

  it("can reselect the hosted Mac runners without repeating the preflight artifact uploads", () => {
    const file = "release-fork-macos.yml";
    const { jobs, on } = readWorkflow(file);
    expect(workflowSource(file)).toContain(
      "needs.preflight.outputs.start_stage == 'build' && endsWith(steps.runner.outputs.sign_runner, '-intel') && 'build-verify' || needs.preflight.outputs.start_stage",
    );
    expect(on?.workflow_dispatch?.inputs?.runner).toEqual({
      default: "auto",
      options: ["auto", "macos-26", "macos-15", "xcode-27"],
    });
    expect(on?.workflow_dispatch?.inputs?.sign_runner).toEqual({
      default: "auto",
      options: ["auto", "macos-26-intel", "macos-15-intel", "macos-26", "macos-15", "xcode-27"],
    });
    const selection = jobs.runners!;
    expect(selection.name).toBe("Select hosted macOS runners");
    expect(selection.needs).toBe("preflight");
    const select = selection.steps!.find((step) =>
      step.run?.includes("fork-release.cjs macos-runners"),
    );
    expect(select?.env?.RUN_ID).toBe("${{ github.run_id }}");
    expect(select?.env?.RUN_ATTEMPT).toBe("${{ github.run_attempt }}");
    expect(select?.run).toContain(
      'fork-release.cjs macos-runners "$MACOS_RUNNER" "$MACOS_SIGN_RUNNER"',
    );
    expect(selection.steps!.some((step) => step.uses?.startsWith("actions/upload-artifact"))).toBe(
      false,
    );
    expect(jobsNeededBy(jobs, "metadata_mac")).toContain("runners");
    for (const job of [jobs.metadata_mac, jobs.desktop_mac_arm64]) {
      expect(job?.with?.runner).toBe("${{ needs.runners.outputs.runner }}");
    }
    expect(jobs.desktop_mac_arm64?.with?.sign_runner).toBe(
      "${{ needs.runners.outputs.sign_runner }}",
    );
    // Fresh releases sign on an Intel macOS pool off the congested ARM64 pool.
    const defaults = selectMacosRunners("auto", "auto", {
      repository: "GigaZoro/CodeShip",
      api: () => ({ total_count: 0, workflow_runs: [] }),
    });
    expect(defaults.runner).not.toContain("intel");
    expect(defaults.signRunner).toContain("intel");
  });

  it("populates the Mac package cache on main using the release tag's native recipe", () => {
    const producerFile = "cache-fork-codex-macos.yml";
    const producer = readWorkflow(producerFile);
    const tag = readWorkflow("release-fork-macos.yml");
    const warm = producer.jobs.metadata_mac!;
    const tagged = tag.jobs.metadata_mac!;
    expect(workflowSource(producerFile)).toContain("push:\n    branches: [main]");
    expect(warm.uses).toBe(tagged.uses);
    expect(warm.with).toEqual({ ...tagged.with, ref: "${{ github.sha }}", runner: "macos-26" });
    expect(producer.concurrency?.group).not.toBe(
      readWorkflow("release-fork.yml").concurrency?.group,
    );
    expect(producer.concurrency?.group).not.toBe(tag.concurrency?.group);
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
