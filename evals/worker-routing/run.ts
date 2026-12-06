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
import { ProviderDriverKind } from "@t3tools/contracts";
import { autoCoordinatorInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { parseCommandLine, positiveInteger } from "../../scripts/lib/command-line.ts";
import { accountRequest, accountRequests, type RequestAccountingInput } from "./accounting.ts";
import { cases } from "./cases.ts";
import { executeTrial, modelCatalog, nativeDialect, subscription } from "./native.ts";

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

function git(root: string, args: readonly string[]) {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.hooksPath=.", ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
      ),
      GIT_CONFIG_GLOBAL: NodeOS.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: time,
      GIT_COMMITTER_DATE: time,
    },
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || "Git failed.");
  return result.stdout.trimEnd();
}

function setup(root: string, entry: Case) {
  NodeFS.mkdirSync(root, { recursive: true });
  git(root, ["init", "--initial-branch=main"]);
  NodeFS.writeFileSync(NodePath.join(root, "index.mjs"), entry.initial);
  git(root, ["add", "index.mjs"]);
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
        "index.mjs",
        ...Object.keys(entry.uncommitted ?? {}).filter((file) => file !== "index.mjs"),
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
      NodeFS.writeFileSync(NodePath.join(root, "index.mjs"), entry.wrong);
      if (check(root, entry, head) === null)
        throw new Error(`${entry.id} wrong edit passes its hidden check.`);
      NodeFS.writeFileSync(NodePath.join(root, "index.mjs"), entry.good);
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

function policyFor(
  parent: Target,
  models: readonly CodexSchema.V2ModelListResponse__Model[],
  workerPolicy?: "task-aware",
) {
  const brief = autoCoordinatorInstructions({
    ...(workerPolicy === undefined ? {} : { workerPolicy }),
    driver: ProviderDriverKind.make("codex"),
    model: parent.model,
    primary: { model: parent.model, options: [{ id: "reasoningEffort", value: parent.effort }] },
    models: models.map((model) => ({
      slug: model.model,
      name: model.displayName,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning effort",
            type: "select",
            options: model.supportedReasoningEfforts.map(({ reasoningEffort }) => ({
              id: reasoningEffort,
              label: reasoningEffort,
            })),
          },
        ],
      },
    })),
  });
  if (brief === null) throw new Error("Current Auto does not supply a native Codex briefing.");
  return brief;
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

interface TrialRow {
  caseId: string;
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
    demandId: `${input.caseId}/${input.sample}/${input.arm.id}`,
    startedAtMs: trial?.startedAtMs ?? null,
    endedAtMs: trial?.endedAtMs ?? null,
    verified: trial !== undefined && input.gradeFailure === null && input.routeFailure === null,
    firstPassVerified: null,
    lifecycleObserved: trial?.lifecycleObserved === true,
    attempts: trial?.attempts ?? [],
  };
  return { ...input, metrics, accounting: accountRequest(metrics) };
}

function writeSummary(directory: string) {
  const rows = NodeFS.readFileSync(NodePath.join(directory, "results.ndjson"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => trialRow(JSON.parse(line) as TrialRow));
  NodeFS.writeFileSync(
    NodePath.join(directory, "summary.json"),
    JSON.stringify(compare(rows), null, 2),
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
  const workers = [...new Set(values["worker-model"] ?? [model])].flatMap((model) =>
    [...new Set(values["worker-effort"] ?? [effort])].map((effort) => ({ model, effort })),
  );
  for (const target of [parent, ...workers]) {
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
  const allArms = trialArms(parent, workers);
  const requestedArms = values.arms?.split(",");
  const arms = allArms.filter(
    ({ id }) => requestedArms === undefined || requestedArms.includes(id),
  );
  if (requestedArms?.some((id) => !arms.some((arm) => arm.id === id))) {
    throw new Error(`Choose arms from ${allArms.map(({ id }) => id).join(", ")}.`);
  }
  const baseline =
    values.baseline === undefined
      ? policyFor(parent, catalog)
      : NodeFS.readFileSync(values.baseline, "utf8").trim();
  const candidate =
    values.candidate === undefined
      ? undefined
      : values.candidate === "task-aware"
        ? policyFor(parent, catalog, "task-aware")
        : NodeFS.readFileSync(values.candidate, "utf8").trim();
  if (baseline.length === 0 || candidate?.length === 0)
    throw new Error("Auto policy files must contain a briefing.");
  const directory = NodePath.resolve(out);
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
        "../shared/codexSubscription.ts",
        "../shared/openAiConnection.ts",
      ]
        .map((file) => NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"))
        .join("\n"),
    ),
    parent,
    arms,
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
        const home = NodePath.join(root, "..", "codex-home");
        const { snapshot, head } = setup(root, entry);
        const brief = arm.context === "inherited" ? entry.brief : freshBrief(entry);
        const policy = instructions(arm, baseline, candidate);
        const common = { caseId: entry.id, sample, arm, snapshot, promptSha256: hash(brief) };
        const row = await (async () => {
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
                Effect.catchCause((cause) =>
                  Effect.succeed({ error: String(Cause.squash(cause)) }),
                ),
              ),
          );
          if ("error" in result) {
            return trialRow({
              ...common,
              unavailable: result.error,
              eligible,
              policySha256,
            });
          }
          const trial = result.trial;
          let gradeFailure: string | null;
          try {
            gradeFailure = check(root, entry, head);
            const diff = git(root, ["diff", "HEAD", "--"]);
            NodeFS.writeFileSync(
              NodePath.join(directory, `${entry.id}-${sample}-${arm.id}.diff`),
              diff,
            );
          } catch (error) {
            gradeFailure = `Could not grade the resulting workspace. ${String(error)}`;
          }
          const invalidRoute = routeFailure(arm, parent, trial);
          return trialRow({
            ...common,
            trial,
            gradeFailure,
            routeFailure: invalidRoute,
            eligible,
            policySha256,
          });
        })();
        NodeFS.appendFileSync(results, `${JSON.stringify(row)}\n`);
        process.stdout.write(
          `${entry.id} ${sample} ${arm.id}: ${row.accounting?.verified ? "verified" : (row.unavailable ?? row.routeFailure ?? "hidden check failed")}\n`,
        );
      }
    }
  }
  writeSummary(directory);
}
