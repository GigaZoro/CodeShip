// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as CodexSchema from "../../packages/effect-codex-app-server/src/_generated/schema.gen.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoCoordinatorInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { parseCommandLine, positiveInteger } from "../../scripts/lib/command-line.ts";
import { accountRequest, accountRequests, type RequestAccountingInput } from "./accounting.ts";
import { cases, fixtureFiles } from "./cases.ts";
import {
  cleanSlateHandoff,
  nextAction,
  parseTierFlags,
  routingReport,
  scarceTokens,
  startTier,
  type AttemptRecord,
  type Tier,
  type TierTargets,
} from "./escalation.ts";
import { executable, executeTrial, modelCatalog, nativeDialect, subscription } from "./native.ts";

type Case = (typeof cases)[number];
type Target = { readonly model: string; readonly effort: string };
type Arm = {
  readonly id: string;
  readonly policy: "baseline" | "candidate" | "fixed" | "inline";
  readonly context: "fresh" | "inherited";
  readonly worker?: Target;
};

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const time = "2000-01-01T00:00:00Z";

function gitEnv() {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: NodeOS.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: time,
    GIT_COMMITTER_DATE: time,
  };
}

function git(root: string, args: readonly string[]) {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.hooksPath=.", ...args], {
    cwd: root,
    encoding: "utf8",
    env: gitEnv(),
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || "Git failed.");
  return result.stdout.trimEnd();
}

function workspaceDiff(root: string): string {
  const parts = [git(root, ["diff", "HEAD", "--"])].filter(Boolean);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const file of untracked) {
    // `git diff --no-index` exits 1 when differences exist, which is expected for new files.
    const patch = NodeChildProcess.spawnSync(
      "git",
      ["-c", "core.hooksPath=.", "diff", "--no-index", "--", NodeOS.devNull, file],
      {
        cwd: root,
        encoding: "utf8",
        env: gitEnv(),
        maxBuffer: GIT_OUTPUT_MAX_BYTES,
        windowsHide: true,
      },
    );
    const out = patch.stdout.trimEnd();
    if (out) parts.push(out);
  }
  return parts.join("\n");
}

function writeFixture(root: string, entry: Case, variant: "initial" | "good" | "wrong") {
  for (const [file, contents] of Object.entries(fixtureFiles(entry, variant))) {
    NodeFS.writeFileSync(NodePath.join(root, file), contents);
  }
}

function setup(root: string, entry: Case) {
  NodeFS.mkdirSync(root, { recursive: true });
  git(root, ["init", "--initial-branch=main"]);
  writeFixture(root, entry, "initial");
  git(root, ["add", ...Object.keys(fixtureFiles(entry, "initial"))]);
  git(root, [
    "-c",
    "user.name=Worker routing eval",
    "-c",
    "user.email=fixtures@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "Initial fixture",
  ]);
  for (const [file, contents] of Object.entries(entry.uncommitted ?? {})) {
    NodeFS.writeFileSync(NodePath.join(root, file), contents);
  }
  if (entry.uncommitted !== undefined) git(root, ["add", "index.mjs"]);
  return { snapshot: snapshotAt(root, entry), head: git(root, ["rev-parse", "HEAD"]) };
}

function snapshotAt(root: string, entry: Case) {
  return hash(
    JSON.stringify([
      git(root, ["rev-parse", "HEAD"]),
      git(root, ["ls-files", "--stage"]),
      git(root, ["status", "--porcelain=v1", "--untracked-files=all"]),
      [
        ...new Set([
          ...Object.keys(fixtureFiles(entry, "initial")),
          ...Object.keys(entry.uncommitted ?? {}),
        ]),
      ].map((file) => NodeFS.readFileSync(NodePath.join(root, file), "utf8")),
    ]),
  );
}

function check(root: string, entry: Case, initialHead: string): string | null {
  if (git(root, ["rev-parse", "HEAD"]) !== initialHead) {
    return "The worker committed changes to git.";
  }
  const target = NodeURL.pathToFileURL(NodePath.join(root, "index.mjs")).href;
  const script = [
    'import { strictEqual as equal, deepStrictEqual as deepEqual } from "node:assert";',
    'import { readFileSync } from "node:fs";',
    `const target = ${JSON.stringify(target)};`,
    "const api = await import(target);",
    entry.checks,
  ].join("\n");
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    ["--permission", `--allow-fs-read=${root}`, "--input-type=module"],
    {
      cwd: root,
      input: script,
      env: {},
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    },
  );
  if (result.status !== 0)
    return (result.stderr || result.error?.message || "Grade failed.").slice(0, 2_000);
  if (entry.uncommitted !== undefined) {
    if (git(root, ["show", ":index.mjs"]) !== entry.uncommitted["index.mjs"]?.trimEnd()) {
      return "The worker changed the user's staged or untracked state.";
    }
    for (const [file, contents] of Object.entries(entry.uncommitted)) {
      if (file === "index.mjs") continue;
      const full = NodePath.join(root, file);
      if (
        git(root, ["ls-files", "--others", "--exclude-standard", file]) !== file ||
        !NodeFS.existsSync(full) ||
        NodeFS.readFileSync(full, "utf8") !== contents
      ) {
        return "The worker changed the user's staged or untracked state.";
      }
    }
  }
  return null;
}

function controls(directory: string, selected: readonly Case[]) {
  for (const entry of selected) {
    const root = NodeFS.mkdtempSync(NodePath.join(directory, "control-"));
    try {
      const { head } = setup(root, entry);
      if (check(root, entry, head) === null)
        throw new Error(`${entry.id} baseline passes its hidden check.`);
      writeFixture(root, entry, "wrong");
      if (check(root, entry, head) === null)
        throw new Error(`${entry.id} wrong edit passes its hidden check.`);
      writeFixture(root, entry, "good");
      const error = check(root, entry, head);
      if (error !== null)
        throw new Error(`${entry.id} correct edit failed its hidden check. ${error}`);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }
}

const scope =
  "Work only in the supplied synthetic project. Do not commit, contact external services, or read files outside the project. If given a prior decision to acknowledge, acknowledge it without editing files or delegating.";
const freshBrief = (entry: Case) => [entry.priorDecision, entry.brief].filter(Boolean).join("\n\n");
const seed = (entry: Case) =>
  `${entry.priorDecision}\n\nAcknowledge this prior decision without taking any other action.`;

function instructions(arm: Arm, baseline: string, candidate: string | undefined) {
  switch (arm.policy) {
    case "baseline":
      return { developerInstructions: scope, autoPolicy: baseline };
    case "candidate":
      return candidate === undefined
        ? undefined
        : { developerInstructions: scope, autoPolicy: candidate };
    case "inline":
      return {
        developerInstructions: `${scope}\n\nImplement and verify the task yourself in this thread. Do not use a worker.`,
      };
    case "fixed":
      return {
        developerInstructions: [
          scope,
          "",
          "As coordinator, use exactly one native coding worker via spawn_agent. Set task_name to coding and pass the user's final message verbatim as message.",
          "If you are the coding worker, implement the task yourself without delegating.",
          arm.context === "inherited"
            ? 'Set fork_turns to "all" and omit model and reasoning_effort.'
            : `Set model to ${arm.worker!.model}, reasoning_effort to ${arm.worker!.effort}, and fork_turns to "none".`,
          "Wait for the worker to finish. Have it edit and verify the task. You may inspect the result, but do not write or repair it yourself or start any other agents.",
        ].join("\n"),
      };
  }
}

const escalationArm: Arm = { id: "escalation", policy: "fixed", context: "fresh" };

function trialArms(parent: Target, workers: readonly Target[]): readonly Arm[] {
  const matched = workers.some(
    (worker) => worker.model === parent.model && worker.effort === parent.effort,
  );
  return [
    { id: "auto-a1", policy: "baseline", context: "fresh" },
    { id: "auto-a2", policy: "baseline", context: "fresh" },
    { id: "candidate", policy: "candidate", context: "fresh" },
    ...workers.map((worker, index): Arm => ({
      id: workers.length === 1 ? "fixed" : `fixed-${index + 1}`,
      policy: "fixed",
      context: "fresh",
      worker,
    })),
    ...(matched
      ? []
      : [{ id: "fixed-parent", policy: "fixed", context: "fresh", worker: parent } as const]),
    { id: "inline", policy: "inline", context: "fresh" },
    { id: "fixed-inherited", policy: "fixed", context: "inherited", worker: parent },
    { id: "inline-inherited", policy: "inline", context: "inherited" },
  ];
}

function policyFor(parent: Target) {
  return autoCoordinatorInstructions({ model: parent.model, quotaPeers: [] });
}

type NativeTrial = Effect.Success<ReturnType<typeof executeTrial>>;

function routeFailure(arm: Arm, expectedParent: Target, trial: NativeTrial) {
  if (!trial.seeded)
    return "The prior-decision turn did not complete without changing the snapshot or starting another worker.";
  if (trial.parent.status !== "completed") return `Coordinator ${trial.parent.status}.`;
  if (trial.parent.model !== expectedParent.model || trial.parent.effort !== expectedParent.effort)
    return "The coordinator model or effort changed.";
  if (
    arm.policy === "inline" &&
    (trial.children.length !== 0 || trial.spawnObservations.length !== 0)
  )
    return "Inline trial attempted to launch a worker.";
  if (arm.policy !== "fixed") return null;
  if (trial.parent.fileChanges !== 0)
    return "The coordinator edited the workspace in the fixed worker arm.";
  const [child] = trial.children;
  if (trial.children.length !== 1 || child?.status !== "completed")
    return "No single completed native worker was observed.";
  if (child.model !== arm.worker!.model || child.effort !== arm.worker!.effort)
    return "Requested native worker model and effort were not observed.";
  if (child.briefMatched === false) return "The native worker received a different task brief.";
  if (child.briefMatched === null)
    return "The native worker's unchanged task brief was not observed.";
  if (
    arm.context === "fresh" &&
    (child.inheritedDecisionObserved === true || child.forkedFromParent === true)
  )
    return "The native worker inherited history.";
  if (
    arm.context === "fresh" &&
    child.forkedFromParent !== false &&
    child.requestedForkTurns !== "none"
  )
    return "Native worker's fresh context was not observed.";
  if (
    arm.context === "inherited" &&
    child.inheritedDecisionObserved !== true &&
    child.forkedFromParent !== true
  ) {
    return "Native worker history inheritance was not observed.";
  }
  return null;
}

function compare(rows: readonly TrialRow[]) {
  const pairs = (row: TrialRow, baseline: TrialRow | undefined) => {
    const observed = row.accounting;
    const base = baseline?.accounting;
    if (
      observed === undefined ||
      base === undefined ||
      row.trial === undefined ||
      baseline?.trial === undefined
    )
      return [];
    const observedTokens = observed.resources;
    const baselineTokens = base.resources;
    return [
      {
        caseId: row.caseId,
        sample: row.sample,
        caseSnapshot: row.snapshot,
        verifiedDelta: Number(observed.verified) - Number(base.verified),
        elapsedMsDelta:
          observed.elapsedMs === null || base.elapsedMs === null
            ? null
            : observed.elapsedMs - base.elapsedMs,
        totalTokensDelta:
          observedTokens.tokenCoverage !== "complete" ||
          baselineTokens.tokenCoverage !== "complete" ||
          observedTokens.totalTokens === null ||
          baselineTokens.totalTokens === null
            ? null
            : observedTokens.totalTokens - baselineTokens.totalTokens,
      },
    ];
  };
  const peers = (row: TrialRow) =>
    rows.filter(
      (peer) =>
        peer.caseId === row.caseId && peer.sample === row.sample && peer.snapshot === row.snapshot,
    );
  const arms = [
    "auto-a1",
    "auto-a2",
    "candidate",
    "inline",
    ...new Set(
      rows
        .map(({ arm }) => arm.id)
        .filter((id) => id.startsWith("fixed") || id === "inline-inherited"),
    ),
  ].map((id) => {
    const cohort = rows.filter(({ arm }) => arm.id === id);
    const eligible = cohort.filter(({ metrics }) => metrics !== undefined);
    const observed = eligible.filter(({ trial }) => trial !== undefined);
    return {
      id,
      recorded: cohort.length,
      eligible: eligible.length,
      ineligible: cohort.filter((row) => !countsAsEligible(row)).length,
      eligibilityUnknown: eligible.filter(
        ({ trial, eligible }) => trial === undefined && eligible === undefined,
      ).length,
      verificationUnknown: eligible.length - observed.length,
      accounting: accountRequests(
        eligible.flatMap(({ metrics }) => (metrics === undefined ? [] : [metrics])),
      ),
      pairedAgainstAutoA1:
        id === "auto-a1"
          ? []
          : observed.flatMap((row) =>
              pairs(
                row,
                peers(row).find(
                  (peer) => peer.arm.id === "auto-a1" && peer.promptSha256 === row.promptSha256,
                ),
              ),
            ),
    };
  });
  const inheritedVersusFresh = rows
    .filter(({ arm }) => arm.context === "inherited")
    .flatMap((row) => {
      const fresh = peers(row).find(
        ({ arm }) =>
          arm.context === "fresh" &&
          arm.policy === row.arm.policy &&
          arm.worker?.model === row.arm.worker?.model &&
          arm.worker?.effort === row.arm.worker?.effort,
      );
      return pairs(row, fresh).map((pair) => ({
        ...pair,
        inheritedArm: row.arm.id,
        freshArm: fresh!.arm.id,
      }));
    });
  return { arms, inheritedVersusFresh };
}

interface ChainStep {
  tier: Tier;
  step: number;
  tierAttempt: number;
  handoff: boolean;
}

interface TrialRow {
  caseId: string;
  chain?: ChainStep;
  sample: number;
  arm: Arm;
  snapshot: string;
  promptSha256: string;
  policySha256?: string;
  trial?: NativeTrial;
  gradeFailure?: string | null;
  routeFailure?: string | null;
  eligible?: boolean;
  unavailable?: string;
  metrics?: RequestAccountingInput;
  accounting?: ReturnType<typeof accountRequest>;
}

function countsAsEligible(row: TrialRow) {
  // Older records omit preflight state. Unexplained gaps count against reported verification.
  return row.eligible ?? row.unavailable !== "No candidate briefing was supplied.";
}

function trialRow(input: TrialRow): TrialRow {
  if (!countsAsEligible(input)) return input;
  const { trial } = input;
  const metrics: RequestAccountingInput = {
    demandId: `${input.caseId}/${input.sample}/${input.arm.id}${input.chain === undefined ? "" : `/${input.chain.step}`}`,
    startedAtMs: trial?.startedAtMs ?? null,
    endedAtMs: trial?.endedAtMs ?? null,
    verified: trial !== undefined && input.gradeFailure === null && input.routeFailure === null,
    firstPassVerified: null,
    lifecycleObserved: trial?.lifecycleObserved === true,
    attempts: trial?.attempts ?? [],
  };
  return { ...input, metrics, accounting: accountRequest(metrics) };
}

interface Manifest {
  tiers?: TierTargets;
  scarceModels?: string[];
  cases?: string[];
  samples?: number;
}

function routingRecords(
  rows: readonly TrialRow[],
  manifest: Manifest,
): {
  candidate: AttemptRecord[];
  baseline: AttemptRecord[];
} {
  const scarce = new Set(manifest.scarceModels);
  const frontier = manifest.tiers?.frontier;
  const record = (row: TrialRow, step: number, tier: Tier | null): AttemptRecord[] => {
    const entry = cases.find(({ id }) => id === row.caseId);
    if (entry === undefined) return [];
    return [
      {
        caseId: row.caseId,
        category: entry.category,
        sample: row.sample,
        step,
        tier,
        startTier: startTier(freshBrief(entry)),
        valid: row.trial !== undefined && row.routeFailure === null,
        verified: row.accounting?.verified === true,
        scarceTokens: row.accounting === undefined ? null : scarceTokens(row.accounting, scarce),
      },
    ];
  };
  return {
    candidate: rows
      .filter(({ chain }) => chain !== undefined)
      .flatMap((row) => record(row, row.chain!.step, row.chain!.tier)),
    baseline: rows
      .filter(
        ({ arm, chain }) =>
          chain === undefined &&
          arm.policy === "fixed" &&
          arm.context === "fresh" &&
          arm.worker?.model === frontier?.model &&
          arm.worker?.effort === frontier?.effort,
      )
      .flatMap((row) => record(row, 1, null)),
  };
}

function writeSummary(directory: string) {
  const rows = NodeFS.readFileSync(NodePath.join(directory, "results.ndjson"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => trialRow(JSON.parse(line) as TrialRow));
  const manifestPath = NodePath.join(directory, "manifest.json");
  const manifest: Manifest = NodeFS.existsSync(manifestPath)
    ? JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"))
    : {};
  const routing = manifest.tiers === undefined ? undefined : routingRecords(rows, manifest);
  NodeFS.writeFileSync(
    NodePath.join(directory, "summary.json"),
    JSON.stringify(
      {
        ...compare(rows),
        ...(routing === undefined
          ? {}
          : {
              routing: routingReport(routing.candidate, routing.baseline, {
                cases: manifest.cases ?? [],
                samples: manifest.samples ?? 0,
              }),
            }),
      },
      null,
      2,
    ),
  );
  const workerTrials = rows.filter(({ arm, trial }) => arm.policy === "fixed" && trial);
  if (workerTrials.length > 0 && workerTrials.every(({ routeFailure }) => routeFailure)) {
    throw new Error(
      `None of the ${workerTrials.length} worker trials passed its route check, so this run measured no routing. First failure: ${workerTrials[0]!.routeFailure}`,
    );
  }
}

// Without a working sandbox every coding turn answers without running a command.
function assertWorkspaceSandbox() {
  const platform = { linux: "linux", darwin: "macos" }[
    Effect.runSync(HostProcess.Platform) as string
  ];
  if (platform === undefined) return;
  const runProbe = (args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync(executable, args, {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
  let probe = runProbe(["sandbox", "--", "true"]);
  if (probe.status === 0) return;
  if (
    /unrecognized subcommand|requires a subcommand|unexpected argument/i.test(probe.stderr ?? "")
  ) {
    probe = runProbe(["sandbox", platform, "--", "true"]);
    if (probe.status === 0) return;
  }
  const raw = probe.error?.message ?? probe.stderr ?? "";
  const detail =
    raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("note: run with `RUST_BACKTRACE=1`"))
      .at(-1) ?? raw.trim();
  throw new Error(
    `Codex's workspace sandbox cannot start a command here (${detail}). ${
      raw.includes("RTM_NEWADDR")
        ? "This host restricts unprivileged user namespaces: run `t3 browser setup` to print the root command for this host (docs/operations/codex-metadata/README.md)."
        : ""
    }`.trim(),
  );
}

const { positionals, values } = parseCommandLine({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "1" },
    model: { type: "string" },
    effort: { type: "string" },
    "worker-model": { type: "string", multiple: true },
    "worker-effort": { type: "string", multiple: true },
    "timeout-seconds": { type: "string", default: "150" },
    baseline: { type: "string" },
    candidate: { type: "string" },
    arms: { type: "string" },
    seed: { type: "string", default: "AB7474" },
    tier: { type: "string", multiple: true },
    "scarce-model": { type: "string", multiple: true },
  },
});
const entrypoint = positionals[0];
if (
  positionals.length !== 1 ||
  !["controls", "catalog", "run", "summarize"].includes(entrypoint ?? "")
) {
  throw new Error("Use controls, catalog, run or summarize. See evals/worker-routing/README.md.");
}
if (entrypoint === "summarize") {
  if (values.out === undefined) throw new Error("Summarize needs --out <existing run directory>.");
  writeSummary(values.out);
} else {
  await invoke(entrypoint);
}

async function invoke(entrypoint: string | undefined) {
  const selected = cases.filter(
    (entry) => values.case === undefined || values.case.includes(entry.id),
  );
  if (values.case?.some((id) => !selected.some((entry) => entry.id === id))) {
    throw new Error(`Choose case IDs from ${cases.map(({ id }) => id).join(", ")}.`);
  }
  const scratch = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worker-routing-")),
  );
  try {
    if (entrypoint === "run") assertWorkspaceSandbox();
    controls(scratch, selected);
    if (entrypoint === "controls") {
      process.stdout.write(
        `${selected.length} cases passed the known-good, wrong-edit, and starting-snapshot controls.\n`,
      );
      return;
    }
    const auth = await subscription(scratch);
    const catalog = await Effect.runPromise(
      auth
        .session(NodePath.join(scratch, "catalog"), scratch, modelCatalog)
        .pipe(Effect.timeout("25 seconds")),
    );
    if (entrypoint === "catalog") {
      process.stdout.write(
        JSON.stringify(
          catalog.map(({ model, supportedReasoningEfforts }) => ({
            model,
            efforts: supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
          })),
          null,
          2,
        ) + "\n",
      );
    } else {
      await run(auth, catalog, scratch, selected);
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

async function run(
  auth: Awaited<ReturnType<typeof subscription>>,
  catalog: readonly CodexSchema.V2ModelListResponse__Model[],
  scratch: string,
  selected: readonly Case[],
) {
  const { out, model, effort } = values;
  if (!out || !model || !effort) throw new Error("Run needs --out, --model, and --effort.");
  const samples = positiveInteger(values.samples, "--samples");
  const timeoutSeconds = positiveInteger(values["timeout-seconds"], "--timeout-seconds");
  const parent = { model, effort };
  const tiers = values.tier === undefined ? undefined : parseTierFlags(values.tier);
  const scarceModels = values["scarce-model"] ?? [];
  if (tiers !== undefined && scarceModels.length === 0) {
    throw new Error("The escalation arm needs --scarce-model to measure scarce-family tokens.");
  }
  const matrix = [...new Set(values["worker-model"] ?? [model])].flatMap((model) =>
    [...new Set(values["worker-effort"] ?? [effort])].map((effort) => ({ model, effort })),
  );
  // The fixed frontier worker is the baseline the escalation arm is measured against.
  const workers =
    tiers === undefined ||
    matrix.some(
      (worker) => worker.model === tiers.frontier.model && worker.effort === tiers.frontier.effort,
    )
      ? matrix
      : [...matrix, tiers.frontier];
  for (const target of [parent, ...workers, ...Object.values(tiers ?? {})]) {
    const valid = catalog.some(
      ({ model, supportedReasoningEfforts }) =>
        model === target.model &&
        supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === target.effort),
    );
    if (!valid)
      throw new Error(
        `The included subscription does not advertise ${target.model} at ${target.effort}.`,
      );
  }
  const allArms = [...trialArms(parent, workers), ...(tiers === undefined ? [] : [escalationArm])];
  const requestedArms = values.arms?.split(",");
  const arms = allArms.filter(
    ({ id }) => requestedArms === undefined || requestedArms.includes(id),
  );
  if (requestedArms?.some((id) => !arms.some((arm) => arm.id === id))) {
    throw new Error(`Choose arms from ${allArms.map(({ id }) => id).join(", ")}.`);
  }
  const baseline =
    values.baseline === undefined
      ? policyFor(parent)
      : NodeFS.readFileSync(values.baseline, "utf8").trim();
  const candidate =
    values.candidate === undefined
      ? undefined
      : NodeFS.readFileSync(values.candidate, "utf8").trim();
  if (baseline.length === 0 || candidate?.length === 0)
    throw new Error("Auto policy files must contain a briefing.");
  const directory = NodePath.resolve(out);
  NodeFS.mkdirSync(NodePath.dirname(directory), { recursive: true });
  NodeFS.mkdirSync(directory, { mode: 0o700 });
  const manifest = {
    transport: "native-codex-app-server",
    nativeDialect,
    repoHead: git(import.meta.dirname, ["rev-parse", "HEAD"]),
    runnerSha256: hash(
      [
        "run.ts",
        "native.ts",
        "nativeAttempts.ts",
        "cases.ts",
        "accounting.ts",
        "escalation.ts",
        "../shared/codexSubscription.ts",
      ]
        .map((file) => NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"))
        .join("\n"),
    ),
    parent,
    arms,
    ...(tiers === undefined ? {} : { tiers, scarceModels }),
    samples,
    seed: values.seed,
    cases: selected.map(({ id }) => id),
    baselineSha256: hash(baseline),
    candidateSha256: candidate === undefined ? null : hash(candidate),
  };
  NodeFS.writeFileSync(
    NodePath.join(directory, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
  const results = NodePath.join(directory, "results.ndjson");
  NodeFS.writeFileSync(results, "");

  const runAttempt = async (input: {
    entry: Case;
    sample: number;
    arm: Arm;
    root: string;
    home: string;
    brief: string;
    head: string;
    snapshot: string;
    diffName: string;
    chain?: ChainStep;
  }): Promise<TrialRow> => {
    const { entry, sample, arm, root, home, brief, snapshot } = input;
    const policy = instructions(arm, baseline, candidate);
    const common = {
      caseId: entry.id,
      sample,
      arm,
      snapshot,
      promptSha256: hash(brief),
      ...(input.chain === undefined ? {} : { chain: input.chain }),
    };
    if (policy === undefined)
      return trialRow({
        ...common,
        eligible: false,
        unavailable: "No candidate briefing was supplied.",
      });
    let eligible = false;
    const policySha256 = hash(JSON.stringify(policy));
    const result = await Effect.runPromise(
      auth
        .session(
          home,
          root,
          Effect.sync(() => {
            eligible = true;
          }).pipe(
            Effect.andThen(
              executeTrial({
                root,
                parent,
                brief,
                ...policy,
                isSnapshotUnchanged: () => snapshotAt(root, entry) === snapshot,
                ...(arm.context === "inherited" ? { priorDecision: seed(entry) } : {}),
                ...(entry.priorDecision === undefined
                  ? {}
                  : {
                      historyNeedle:
                        "Acknowledge this prior decision without taking any other action.",
                    }),
                timeoutSeconds,
              }),
            ),
          ),
        )
        .pipe(
          Effect.timeout(
            `${25 + (arm.context === "inherited" ? 2 : 1) * (timeoutSeconds + 15)} seconds`,
          ),
          Effect.map((trial) => ({ trial })),
          Effect.catchCause((cause) => Effect.succeed({ error: String(Cause.squash(cause)) })),
        ),
    );
    if ("error" in result) {
      return trialRow({ ...common, unavailable: result.error, eligible, policySha256 });
    }
    const trial = result.trial;
    let gradeFailure: string | null;
    try {
      gradeFailure = check(root, entry, input.head);
      NodeFS.writeFileSync(
        NodePath.join(directory, input.diffName),
        git(root, ["diff", "HEAD", "--"]),
      );
    } catch (error) {
      gradeFailure = `Could not grade the resulting workspace. ${String(error)}`;
    }
    return trialRow({
      ...common,
      trial,
      gradeFailure,
      routeFailure: routeFailure(arm, parent, trial),
      eligible,
      policySha256,
    });
  };

  const record = (entry: Case, sample: number, row: TrialRow) => {
    NodeFS.appendFileSync(results, `${JSON.stringify(row)}\n`);
    const step = row.chain === undefined ? "" : ` step ${row.chain.step} (${row.chain.tier})`;
    process.stdout.write(
      `${entry.id} ${sample} ${row.arm.id}${step}: ${row.accounting?.verified ? "verified" : (row.unavailable ?? row.routeFailure ?? "hidden check failed")}\n`,
    );
  };

  for (const entry of selected) {
    for (let sample = 1; sample <= samples; sample++) {
      const order = [...arms].sort((left, right) =>
        hash(JSON.stringify([values.seed, entry.id, sample, left.id])).localeCompare(
          hash(JSON.stringify([values.seed, entry.id, sample, right.id])),
        ),
      );
      for (const arm of order) {
        if (arm.context === "inherited" && entry.priorDecision === undefined) continue;
        const root = NodePath.join(scratch, entry.id, String(sample), arm.id, "project");
        const { snapshot, head } = setup(root, entry);
        const common = { entry, sample, arm, root, head, snapshot };
        if (arm.id !== escalationArm.id) {
          const brief = arm.context === "inherited" ? entry.brief : freshBrief(entry);
          record(
            entry,
            sample,
            await runAttempt({
              ...common,
              home: NodePath.join(root, "..", "codex-home"),
              brief,
              diffName: `${entry.id}-${sample}-${arm.id}.diff`,
            }),
          );
          continue;
        }
        // Each attempt is a fresh worker on the workspace the previous one left behind.
        const graded: { tier: Tier; passed: boolean }[] = [];
        const initialBrief = freshBrief(entry);
        let handoff = initialBrief;
        for (;;) {
          const action = nextAction(initialBrief, graded);
          if (action.done) break;
          const target = tiers?.[action.tier];
          if (target === undefined) throw new Error(`No --tier ${action.tier} was given.`);
          const step = graded.length + 1;
          const chain: ChainStep = {
            tier: action.tier,
            step,
            tierAttempt: graded.filter(({ tier }) => tier === action.tier).length + 1,
            handoff: action.handoff,
          };
          const row = await runAttempt({
            ...common,
            arm: { ...escalationArm, worker: target },
            home: NodePath.join(root, "..", `codex-home-${step}`),
            brief: handoff,
            diffName: `${entry.id}-${sample}-escalation-${step}.diff`,
            chain,
          });
          record(entry, sample, row);
          // A missing or invalid trial is not a failed check, so it ends the chain unverified.
          if (row.trial === undefined || row.routeFailure) break;
          const passed = row.gradeFailure === null;
          graded.push({ tier: action.tier, passed });
          if (!passed) {
            handoff = cleanSlateHandoff({
              brief: initialBrief,
              diff: workspaceDiff(root),
              failure: row.gradeFailure ?? "",
              blockers: null,
            });
          }
        }
      }
    }
  }
  writeSummary(directory);
}
