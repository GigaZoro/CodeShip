// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow file as plain text, like GitHub does, and runs its shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const Step = Schema.Record(Schema.String, Schema.Unknown);
const Job = Schema.Struct({
  name: Schema.optional(Schema.String),
  outputs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  if: Schema.optional(Schema.String),
  needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  "runs-on": Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  steps: Schema.Array(Step),
});
const Workflow = Schema.Struct({
  on: Schema.optional(
    Schema.Struct({
      workflow_call: Schema.optional(
        Schema.Struct({
          outputs: Schema.optional(
            Schema.Record(Schema.String, Schema.Struct({ value: Schema.String })),
          ),
          inputs: Schema.optional(
            Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
          ),
        }),
      ),
    }),
  ),
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  jobs: Schema.Record(Schema.String, Job),
});
const workflow = Schema.decodeSync(fromYaml(Workflow))(
  NodeFS.readFileSync(new URL("../.github/workflows/release-desktop.yml", import.meta.url), "utf8"),
);
const build = workflow.jobs.build!;
const sign = workflow.jobs.sign!;
const verify = workflow.jobs.verify!;

const runOf = (step: typeof Step.Type) => (typeof step.run === "string" ? step.run : "");
const usesOf = (step: typeof Step.Type) => (typeof step.uses === "string" ? step.uses : "");
const withOf = (step: typeof Step.Type): Record<string, unknown> =>
  typeof step.with === "object" && step.with !== null ? (step.with as Record<string, unknown>) : {};
const needsOf = (job: typeof Job.Type): ReadonlyArray<string> =>
  job.needs === undefined ? [] : typeof job.needs === "string" ? [job.needs] : job.needs;
const readsSecrets = (value: unknown) => /\$\{\{[^}]*\bsecrets\./.test(JSON.stringify(value));

const extractPackagerCalls = (jobName: string, job: typeof Job.Type) =>
  job.steps.flatMap((step, index) => {
    const run = runOf(step);
    const kind = /dist:desktop:artifact/.test(run)
      ? "desktop"
      : /build-cli-archive\.ts(?!\s+await-notarization\b)/.test(run)
        ? "cli"
        : undefined;
    if (kind === undefined) return [];
    return [
      {
        jobName,
        index,
        kind,
        name: step.name,
        condition: typeof step.if === "string" ? step.if : "",
        phase: /--phase\s+(\w+)/.exec(run)?.[1],
        stageDir: /--stage-dir\s+"([^"]+)"/.exec(run)?.[1],
      },
    ];
  });

const findSigningJobViolations = (candidate: typeof Workflow.Type): Array<string> => {
  const violations: Array<string> = [];
  if (readsSecrets(candidate.env ?? {})) {
    violations.push("workflow.env reads secrets");
  }
  for (const [jobName, job] of Object.entries(candidate.jobs)) {
    if (!readsSecrets(job)) continue;
    if (readsSecrets(job.env ?? {})) {
      violations.push(`${jobName}.env exposes secrets to every step`);
    }
    for (const step of job.steps) {
      const label = `${jobName}/${String(step.name ?? usesOf(step) ?? "step")}`;
      const uses = usesOf(step);
      if (uses.includes("setup-ci-deps")) {
        const installArgs = String(withOf(step)["install-args"] ?? "");
        if (!/(^|\s)--ignore-scripts(\s|$)/.test(installArgs)) {
          violations.push(`${label}: setup-ci-deps must pass --ignore-scripts`);
        }
        if (!/(^|\s)--frozen-lockfile(\s|$)/.test(installArgs)) {
          violations.push(`${label}: setup-ci-deps must pass --frozen-lockfile`);
        }
      }
      const run = runOf(step);
      for (const line of run.split("\n")) {
        if (/^\s*#/.test(line)) continue;
        if (
          /\b(?:pnpm|vp|npm|yarn)\s+(?:install|ci|add)\b/.test(line) &&
          !/--ignore-scripts/.test(line)
        ) {
          violations.push(`${label}: package install without --ignore-scripts (${line.trim()})`);
        }
      }
      for (const forbidden of [
        { pattern: /\bcargo\s+build\b|\bcargo-xwin\b/, reason: "compiles Rust in signing job" },
        { pattern: /\bbuild-exe\b/, reason: "builds CLI executable in signing job" },
        { pattern: /\besbuild\b/, reason: "runs esbuild in signing job" },
        { pattern: /--phase\s+stage\b/, reason: "runs staging phase in signing job" },
        {
          pattern: /smoke-desktop-app|smoke-cli-archive|verify-windows-desktop-artifact/,
          reason: "executes packaged artifact in signing job",
        },
      ]) {
        if (forbidden.pattern.test(run)) {
          violations.push(`${label}: ${forbidden.reason}`);
        }
      }
    }
  }
  return violations;
};

describe("desktop release build", () => {
  it.skipIf(isWindowsHost)("selects a compatible SDK when macOS defaults to an older Xcode", () => {
    const sdkIndex = build.steps.findIndex((step) => step.name === "Select macOS build SDK");
    const stage = extractPackagerCalls("build", build).find((call) => call.kind === "desktop");
    expect(sdkIndex).toBeGreaterThanOrEqual(0);
    expect(sdkIndex).toBeLessThan(stage!.index);
    const step = build.steps[sdkIndex]!;
    expect(step.if).toBe("inputs.platform == 'mac'");

    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-release-sdk-"));
    try {
      const developerDir = NodePath.join(root, "Xcode_26.3.app", "Contents", "Developer");
      const githubEnv = NodePath.join(root, "github-env");
      NodeFS.mkdirSync(developerDir, { recursive: true });
      const selection = runOf(step).replace("/Applications/", '"$TEST_APPLICATIONS"/');
      const script = [
        'xcrun() { if [[ -n "${DEVELOPER_DIR:-}" ]]; then echo 26.2; else echo 15.5; fi; }',
        selection,
      ].join("\n");
      const result = NodeChildProcess.spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: {
          ...process.env,
          DEVELOPER_DIR: "",
          GITHUB_ENV: githubEnv,
          TEST_APPLICATIONS: root,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(NodeFS.readFileSync(githubEnv, "utf8")).toBe(`DEVELOPER_DIR=${developerDir}\n`);
    } finally {
      NodeFS.rmSync(root, { force: true, recursive: true });
    }
  });

  it("isolates signing secrets to a dedicated sign job separate from build and verify", () => {
    expect(build).toBeDefined();
    expect(sign).toBeDefined();
    expect(verify).toBeDefined();

    expect(readsSecrets(workflow.env ?? {})).toBe(false);
    expect(readsSecrets(build)).toBe(false);
    expect(readsSecrets(verify)).toBe(false);
    expect(readsSecrets(sign)).toBe(true);

    expect(needsOf(sign)).toContain("build");
    expect(needsOf(verify)).toContain("sign");
    expect(findSigningJobViolations(workflow)).toEqual([]);
  });

  it("rejects any signing job that runs dependency install scripts, builds from source, or runs the packaged app", () => {
    const clone = () =>
      structuredClone(workflow) as {
        env?: Record<string, unknown>;
        jobs: Record<
          string,
          {
            needs?: string | Array<string>;
            env?: Record<string, unknown>;
            steps: Array<Record<string, unknown>>;
          }
        >;
      };

    const withoutIgnoreScripts = clone();
    const setupStep = withoutIgnoreScripts.jobs.sign!.steps.find((step) =>
      usesOf(step).includes("setup-ci-deps"),
    )!;
    setupStep.with = { "install-args": "--frozen-lockfile" };
    expect(findSigningJobViolations(withoutIgnoreScripts)).toContainEqual(
      expect.stringContaining("--ignore-scripts"),
    );

    const withRawInstall = clone();
    withRawInstall.jobs.sign!.steps.push({
      name: "Rogue install",
      run: "pnpm install --frozen-lockfile",
    });
    expect(findSigningJobViolations(withRawInstall)).toContainEqual(
      expect.stringContaining("package install without --ignore-scripts"),
    );

    const withBuildStep = clone();
    withBuildStep.jobs.sign!.steps.push({
      name: "Stage inside sign",
      run: "vp run dist:desktop:artifact --phase stage",
    });
    expect(findSigningJobViolations(withBuildStep)).toContainEqual(
      expect.stringContaining("staging phase in signing job"),
    );

    const withLaunchInSign = clone();
    withLaunchInSign.jobs.sign!.steps.push({
      name: "Launch inside sign",
      run: "node scripts/smoke-desktop-app.ts --executable app",
    });
    expect(findSigningJobViolations(withLaunchInSign)).toContainEqual(
      expect.stringContaining("executes packaged artifact in signing job"),
    );
  });

  it("signs only staged build output transferred from the secret-free build job", () => {
    const buildCalls = extractPackagerCalls("build", build);
    const signCalls = extractPackagerCalls("sign", sign);

    // Every packager invocation declares an explicit phase.
    for (const call of [...buildCalls, ...signCalls]) {
      expect(call.phase === "stage" || call.phase === "package", String(call.name)).toBe(true);
    }

    // Build stages both desktop and CLI, and only packages the unsigned Linux CLI archive early
    // so Windows builds can consume it without waiting for signing.
    expect(buildCalls.filter((call) => call.kind === "desktop").map((call) => call.phase)).toEqual([
      "stage",
    ]);
    for (const buildPkg of buildCalls.filter((call) => call.phase === "package")) {
      expect(buildPkg.kind).toBe("cli");
      expect(buildPkg.condition).toContain("inputs.platform == 'linux'");
    }

    // Sign only packages pre-staged outputs matching build's stage directories.
    expect(signCalls.map((call) => [call.kind, call.phase])).toEqual([
      ["cli", "package"],
      ["desktop", "package"],
    ]);
    for (const packaged of signCalls) {
      const staged = buildCalls.find(
        (step) =>
          step.phase === "stage" &&
          step.kind === packaged.kind &&
          step.stageDir === packaged.stageDir,
      );
      expect(staged, String(packaged.name)).toBeDefined();
    }

    // Build uploads the staged output archive and sign downloads it before packaging.
    const uploadStage = build.steps.find(
      (step) =>
        usesOf(step).startsWith("actions/upload-artifact@") &&
        String(withOf(step).name ?? "").startsWith("desktop-stage-"),
    );
    const downloadStageIndex = sign.steps.findIndex(
      (step) =>
        usesOf(step).startsWith("actions/download-artifact@") &&
        String(withOf(step).name ?? "").startsWith("desktop-stage-"),
    );
    expect(uploadStage).toBeDefined();
    expect(downloadStageIndex).toBeGreaterThanOrEqual(0);
    for (const packaged of signCalls) {
      expect(downloadStageIndex).toBeLessThan(packaged.index);
    }
  });

  it("runs launch checks, CLI smoke tests, and Windows native checks in the secret-free verify job", () => {
    const verifyNames = verify.steps.map((step) => String(step.name ?? ""));
    expect(verifyNames).toContain("Verify packaged natives");
    expect(verifyNames).toContain("Smoke-test CLI archive");
    expect(verifyNames).toContain("Smoke-test resource monitor");
    expect(verifyNames).toContain("Launch check");
  });

  it("gates resumed stages on start_stage without bypassing signing isolation or untrusted-bundle guards", () => {
    expect(workflow.on?.workflow_call?.inputs?.start_stage?.default).toBe("build");
    expect(build.if).toBe("inputs.start_stage == 'build'");
    expect(sign.if).toContain("always() && !cancelled()");
    expect(sign.if).toContain("inputs.start_stage == 'build' && needs.build.result == 'success'");
    expect(sign.if).toContain(
      "inputs.start_stage == 'sign' && !inputs.untrusted_bundle && !inputs.cli_archive && inputs.verify_runner == '' && needs.build.result == 'skipped'",
    );
    expect(verify.if).toContain("always() && !cancelled()");
    expect(verify.if).toContain(
      "(inputs.start_stage == 'build' || inputs.start_stage == 'sign') && needs.sign.result == 'success'",
    );
    expect(verify.if).toContain(
      "inputs.start_stage == 'verify' && !inputs.untrusted_bundle && !inputs.cli_archive && inputs.verify_runner == '' && needs.sign.result == 'skipped'",
    );
  });

  it("lets callers route the isolated sign job onto a separate runner without changing build or verify", () => {
    expect(workflow.on?.workflow_call?.inputs?.sign_runner?.default).toBe("");
    expect(build["runs-on"]).toBe("${{ inputs.runner }}");
    expect(sign["runs-on"]).toBe(
      "${{ inputs.sign_runner != '' && inputs.sign_runner || inputs.runner }}",
    );
    expect(verify["runs-on"]).toBe(
      "${{ inputs.verify_runner != '' && inputs.verify_runner || inputs.runner }}",
    );
  });

  it("uses the same secret-free ARM runner to build and launch the signed Mac app", () => {
    const paired = workflow.jobs.build_and_verify!;
    const ready = workflow.jobs.stage_ready!;
    expect(paired?.if).toBe("inputs.start_stage == 'build-verify'");
    expect(paired["runs-on"]).toBe(build["runs-on"]);
    expect(readsSecrets(paired)).toBe(false);
    expect(readsSecrets(ready)).toBe(false);
    expect(ready["runs-on"]).toBe("ubuntu-24.04");
    expect(ready.if).toBe(paired.if);
    expect(needsOf(ready)).toEqual([]);
    expect(needsOf(sign)).toContain("stage_ready");
    expect(sign.if).toContain(
      "inputs.start_stage == 'build-verify' && needs.stage_ready.result == 'success'",
    );
    expect(verify.if).not.toContain("build-verify");

    const names = paired.steps.map((step) => step.name);
    const stages = [
      "Upload staged build output",
      "Wait for signing",
      "Download signed Mac app",
      "Launch check",
    ];
    const indexes = stages.map((stage) => names.indexOf(stage));
    expect(Math.min(...indexes)).toBeGreaterThan(0);
    expect(indexes).toEqual(indexes.toSorted((a, b) => a - b));
    for (const index of indexes.slice(1)) expect(paired.steps[index]!.if).toBe(paired.if);
    const signed = sign.steps.find((step) => step.name === "Upload build artifacts")!;
    expect(withOf(paired.steps[indexes[2]!]!).name).toBe(withOf(signed).name);
    const launch = runOf(paired.steps[indexes[3]!]!);
    expect(launch).toBe(runOf(verify.steps.find((step) => step.name === "Launch check")!));
    const beforeLaunch = launch.split("node scripts/smoke-desktop-app.ts")[0]!;
    for (const key of Object.keys(paired.env!)) {
      expect(beforeLaunch).toMatch(new RegExp(`unset .*\\b${key}\\b`));
    }
    for (const job of [paired, verify]) {
      expect(job.steps.find((step) => step.name === "Launch check")!.id).toBe("launch_check");
      expect(job.outputs?.launch_result).toBe("${{ steps.launch_check.outcome }}");
    }
    expect(workflow.on?.workflow_call?.outputs?.launch_result?.value).toBe(
      "${{ jobs.build_and_verify.outputs.launch_result || jobs.verify.outputs.launch_result }}",
    );
  });

  it("only signals the uploaded stage and successful signer in this attempt", async () => {
    const paired = workflow.jobs.build_and_verify!;
    const gate = workflow.jobs.stage_ready!.steps[0]!;
    const wait = paired.steps.find((step) => step.name === "Wait for signing")!;
    const upload = paired.steps.find((step) => step.name === "Upload staged build output")!;
    const stage = { name: upload.name, conclusion: "success" };
    const staged = { status: "in_progress", steps: [stage] };
    const failed = { status: "completed", conclusion: "failure" };
    const signed = { status: "completed", conclusion: "success" };
    let waits: Array<number> = [];
    const run = (
      step: typeof Step.Type,
      producer: typeof Job.Type,
      ...events: Array<typeof Step.Type | Error>
    ) => {
      waits = [];
      const signals = new Set<AbortSignal>();
      const name =
        "Desktop macOS arm64 / " + producer.name!.replace("${{ inputs.label }}", "macOS arm64");
      const request = async (endpoint: string, params: Record<string, unknown>) => {
        const { signal } = params.request as { signal: AbortSignal };
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signals.has(signal)).toBe(false);
        signals.add(signal);
        expect(params).toMatchObject({ run_id: 42, attempt_number: 2 });
        if (
          endpoint === "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}"
        ) {
          return { data: { run_started_at: "2026-12-13T23:57:59Z" } };
        }
        expect(endpoint).toBe(
          "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs",
        );
        const event = events.shift();
        if (!event) throw new Error("Unexpected extra wait");
        if (event instanceof Error) throw event;
        const stale = { name, run_attempt: 1, ...signed, steps: [stage] };
        const current = { name, run_attempt: 2, started_at: "2026-12-13T23:58:05Z", ...event };
        return { data: { jobs: [stale, current] } };
      };
      return NodeVM.runInNewContext(`(async () => { ${String(withOf(step).script)} })()`, {
        AbortSignal,
        context: { runId: 42 },
        core: { info: () => undefined, warning: () => undefined },
        github: { request },
        process: { env: { GITHUB_RUN_ATTEMPT: "2", ...(step.env as Record<string, string>) } },
        setTimeout: (resolve: () => void, ms: number) => {
          waits.push(ms);
          resolve();
        },
      }) as Promise<void>;
    };

    await expect(run(gate, paired, { status: "queued" }, staged)).resolves.toBeUndefined();
    await expect(run(gate, paired, failed)).rejects.toThrow("Upload staged build output");
    await expect(run(wait, sign, staged, signed)).resolves.toBeUndefined();
    await expect(run(wait, sign, { ...failed, steps: [stage] })).rejects.toThrow("signing");
    await expect(run(wait, sign, { ...failed, conclusion: "skipped" })).rejects.toThrow("skipped");
    const carried = { ...signed, started_at: "2026-12-13T23:50:35Z", steps: [stage] };
    await expect(run(gate, paired, carried)).rejects.toThrow("earlier attempt");
    await expect(run(wait, sign, carried)).rejects.toThrow("earlier attempt");
    const timeout = new DOMException("request timed out", "TimeoutError");
    const outage = Object.assign(new Error("unavailable"), { status: 503 });
    const forbidden = Object.assign(new Error("forbidden"), { status: 403 });
    await expect(run(gate, paired, timeout, staged)).resolves.toBeUndefined();
    await expect(run(wait, sign, outage, signed)).resolves.toBeUndefined();
    await expect(run(wait, sign, forbidden, signed)).rejects.toBe(forbidden);
    await expect(run(wait, sign, timeout, outage, timeout, outage, signed)).rejects.toBe(outage);

    // One waits in each of the three builds of a release, on a quota that all workflows share.
    const building = { status: "in_progress", steps: [] };
    await run(gate, paired, { status: "queued" }, { status: "queued" }, building, building, staged);
    expect(waits).toEqual([60_000, 60_000, 15_000, 15_000]);
    const usedUp = Object.assign(new Error("API rate limit exceeded for installation."), {
      status: 403,
    });
    const refusals = Array.from({ length: 5 }, () => usedUp);
    await expect(run(gate, paired, ...refusals, outage, staged)).resolves.toBeUndefined();
    expect(waits).toEqual([...refusals.map(() => 60_000), 1000]);
    await expect(
      run(gate, paired, outage, usedUp, outage, usedUp, outage, outage, staged),
    ).rejects.toBe(outage);
  });

  it("removes the signing material a step wrote before the next step runs", () => {
    for (const step of sign.steps.filter(readsSecrets)) {
      const run = runOf(step);
      const name = String(step.name);
      expect(run, name).not.toMatch(/GITHUB_ENV|GITHUB_PATH|GITHUB_OUTPUT/);
      const written = [...run.matchAll(/printf '%s' "\$\w+"[^\n>]*>\s*"\$(\w+)"/g)].map(
        (match) => match[1]!,
      );
      const keychains = [...run.matchAll(/security create-keychain .* "([^"]+)"\n/g)].map(
        (match) => match[1]!,
      );
      if (written.length === 0 && keychains.length === 0) continue;
      expect(run, name).toMatch(/trap cleanup EXIT/);
      for (const variable of written) {
        expect(run, `${name}: ${variable}`).toMatch(new RegExp(`\\b${variable}="\\$signing_dir/`));
      }
      for (const keychain of keychains) {
        expect(keychain, name).toMatch(/^\$signing_dir\//);
      }
      if (/dist:desktop:artifact/.test(run)) {
        // electron-builder makes its own keychain from CSC_LINK in this folder.
        expect(run, name).toContain('export APP_BUILDER_TMP_DIR="$signing_dir/');
        expect(run, name).toContain('export ELECTRON_BUILDER_CACHE="$signing_dir/');
      }
    }
  });

  it("gives each platform only the secrets it signs with", () => {
    for (const step of sign.steps.filter(readsSecrets)) {
      for (const [variable, value] of Object.entries(step.env ?? {})) {
        if (!readsSecrets(value)) continue;
        const scoped = /^\$\{\{ inputs\.platform == '(\w+)' && secrets\.(\w+) \|\| '' \}\}$/.exec(
          String(value),
        );
        expect(scoped, `${String(step.name)}: ${variable}`).not.toBeNull();
        expect(scoped![1], `${String(step.name)}: ${variable}`).toBe(
          scoped![2]!.startsWith("AZURE_") ? "win" : "mac",
        );
      }
    }
  });

  describe.skipIf(isWindowsHost)("signing step cleanup", () => {
    const cleanupSteps = sign.steps.filter(
      (step) => readsSecrets(step) && runOf(step).includes("trap cleanup EXIT"),
    );
    const keychainSteps = cleanupSteps.filter((step) =>
      /security create-keychain|dist:desktop:artifact/.test(runOf(step)),
    );
    // A keychain electron-builder added, in a folder whose path has a space.
    const securityStub = `#!/bin/sh
echo "$*" >> "$FIXTURE_ROOT/security.log"
case "$1" in
  list-keychains) printf '    "%s"\\n' "$HOME/login.keychain-db" "$(cat "$FIXTURE_ROOT/signing-dir")/electron builder.keychain" ;;
  delete-keychain) exit "$DELETE_STATUS" ;;
esac
`;
    const runCleanup = (step: typeof Step.Type, deleteStatus: number, body: string) => {
      const run = runOf(step);
      const prelude = run.slice(
        run.indexOf('signing_dir=""'),
        run.indexOf("trap cleanup EXIT") + "trap cleanup EXIT".length,
      );
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-signing-cleanup-"));
      try {
        NodeFS.mkdirSync(NodePath.join(root, "bin"));
        NodeFS.writeFileSync(NodePath.join(root, "bin", "security"), securityStub, { mode: 0o755 });
        const script = `${prelude}
signing_dir="$(mktemp -d "$FIXTURE_ROOT/signing dir.XXXXXX")"
keychain="$signing_dir/signing.keychain-db"
touch "$keychain" "$signing_dir/AuthKey.p8"
printf '%s' "$signing_dir" > "$FIXTURE_ROOT/signing-dir"
${body}
`;
        const result = NodeChildProcess.spawnSync(
          "bash",
          ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
          {
            env: {
              PATH: `${NodePath.join(root, "bin")}:${process.env.PATH ?? ""}`,
              HOME: root,
              FIXTURE_ROOT: root,
              DELETE_STATUS: String(deleteStatus),
            },
            encoding: "utf8",
          },
        );
        const signingDir = NodeFS.readFileSync(NodePath.join(root, "signing-dir"), "utf8");
        const securityLog = NodePath.join(root, "security.log");
        return {
          status: result.status,
          stderr: result.stderr,
          signingDirLeft: NodeFS.existsSync(signingDir),
          deleted: (NodeFS.existsSync(securityLog) ? NodeFS.readFileSync(securityLog, "utf8") : "")
            .split("\n")
            .filter((line) => line.startsWith("delete-keychain "))
            .map((line) => line.slice("delete-keychain ".length).replace(signingDir, "<signing>")),
        };
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    };

    it("runs a signing step's cleanup in each step that writes signing material", () => {
      expect(cleanupSteps.map((step) => step.name)).toEqual([
        "Package CLI archive",
        "Package desktop artifact",
        "Await CLI notarization",
      ]);
      expect(keychainSteps.map((step) => step.name)).toEqual([
        "Package CLI archive",
        "Package desktop artifact",
      ]);
    });

    it.each(keychainSteps.map((step) => [String(step.name), step] as const))(
      "%s removes every keychain and the folder even when a removal fails",
      (_name, step) => {
        const result = runCleanup(step, 1, "exit 0");

        expect(result.deleted).toEqual([
          "<signing>/electron builder.keychain",
          "<signing>/signing.keychain-db",
        ]);
        expect(result.signingDirLeft).toBe(false);
        expect(result.status, result.stderr).toBe(1);
      },
    );

    it.each(cleanupSteps.map((step) => [String(step.name), step] as const))(
      "%s keeps the failure of the build it cleans up after",
      (_name, step) => {
        const result = runCleanup(step, 0, "exit 3");

        expect(result.signingDirLeft).toBe(false);
        expect(result.status, result.stderr).toBe(3);
      },
    );
  });

  it("reads a relay tracing value that ends in '='", () => {
    const reader = runOf(
      build.steps.find((step) => runOf(step).includes("relay-client-tracing.env"))!,
    );
    expect(reader).not.toMatch(/IFS='='/);
    expect(reader).toContain('value="${line#*=}"');
  });

  it("hands the relay tracing config to the CLI executable build alone", () => {
    const readers = build.steps.flatMap((step, index) =>
      JSON.stringify(step).includes("relay-client-tracing") ? [index] : [],
    );
    const download = build.steps.findIndex(
      (step) =>
        usesOf(step).startsWith("actions/download-artifact@") &&
        JSON.stringify(step.with).includes("relay-client-tracing-config"),
    );
    // Downloaded just before the one step that reads it, which deletes it on exit and keeps it
    // out of $GITHUB_ENV, so no later install can read it.
    expect(readers).toEqual([download, download + 1]);
    const reader = runOf(build.steps[download + 1]!);
    expect(reader).toContain("build-exe");
    expect(reader).toMatch(/trap 'rm -rf "\$config_dir"' EXIT/);
    expect(reader).not.toContain("GITHUB_ENV");
  });
});
