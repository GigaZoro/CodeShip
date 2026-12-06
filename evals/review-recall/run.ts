// An eval script, not server code: it reads case files and writes result rows directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { parseCommandLine, positiveInteger } from "../../scripts/lib/command-line.ts";
import { cases } from "./cases.ts";
import { isClaudeUsageStop, openClaudeReviewer } from "./claude.ts";
import { modelCatalog, reviewInCodex, subscription } from "./codex.ts";
import { checkCases, readDiff } from "./controls.ts";
import { parseDiff } from "./diff.ts";
import {
  baselineFrom,
  compare,
  parseFindings,
  report,
  summarize,
  type ReviewCase,
  type ReviewRow,
} from "./grade.ts";
import { reviewPrompt } from "./prompt.ts";
import { reviewers, routes, type Reviewer, type Route } from "./routes.ts";

const { positionals, values } = parseCommandLine({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    case: { type: "string", multiple: true },
    route: { type: "string", multiple: true },
    samples: { type: "string", default: "1" },
    baseline: { type: "string" },
    "claude-config-dir": { type: "string" },
    concurrency: { type: "string", default: "3" },
    "timeout-seconds": { type: "string", default: "600" },
  },
});

function choose<T extends { readonly id: string }>(
  all: ReadonlyArray<T>,
  ids: ReadonlyArray<string> | undefined,
  flag: string,
) {
  const unknown = ids?.filter((id) => !all.some((entry) => entry.id === id)) ?? [];
  if (unknown.length > 0) {
    throw new Error(
      `Unknown ${flag} ${unknown.join(", ")}. Choose from ${all.map(({ id }) => id).join(", ")}.`,
    );
  }
  return all.filter(({ id }) => ids === undefined || ids.includes(id));
}

const selectedCases = choose<ReviewCase>(cases, values.case, "--case");

if (positionals[0] === "controls" && positionals.length === 1) {
  checkCases(selectedCases);
  process.stdout.write(
    `${selectedCases.length} cases parse, and every defect line is in its changed file.\n`,
  );
} else if (positionals.length === 0) {
  await run(selectedCases, choose<Route>(routes, values.route, "--route"));
} else {
  throw new Error("Use --out <directory>, or controls. See evals/review-recall/README.md.");
}

async function run(selected: ReadonlyArray<ReviewCase>, selectedRoutes: ReadonlyArray<Route>) {
  if (values.out === undefined) throw new Error("A run needs --out <new directory>.");
  const samples = positiveInteger(values.samples, "--samples");
  const concurrency = positiveInteger(values.concurrency, "--concurrency");
  const timeoutSeconds = positiveInteger(values["timeout-seconds"], "--timeout-seconds");
  const baseline =
    values.baseline === undefined
      ? undefined
      : baselineFrom(
          JSON.parse(
            NodeFS.readFileSync(
              NodeFS.statSync(values.baseline).isDirectory()
                ? NodePath.join(values.baseline, "summary.json")
                : values.baseline,
              "utf8",
            ),
          ),
        );
  checkCases(selected);
  const needed = reviewers.filter(({ id }) =>
    selectedRoutes.some((route) => route.reviewers.includes(id)),
  );
  const scratch = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-recall-")),
  );
  try {
    // Reviews run in an empty folder, away from this checkout and its instructions.
    const workspace = NodePath.join(scratch, "workspace");
    NodeFS.mkdirSync(workspace);

    const skipped: Record<string, string> = {};
    const configDir = values["claude-config-dir"];
    const claude = needed.filter(({ provider }) => provider === "claude");
    let claudeReview:
      | Extract<Awaited<ReturnType<typeof openClaudeReviewer>>, { review: unknown }>["review"]
      | undefined;
    if (claude.length > 0) {
      // The gate runs once, before any review: a review that bills cannot be taken back.
      const claudeReviewer =
        configDir === undefined
          ? {
              problem:
                "no --claude-config-dir was given; the runner never reads the default Claude login",
            }
          : await openClaudeReviewer(NodePath.resolve(configDir), workspace);
      if ("problem" in claudeReviewer) {
        for (const { id } of claude) skipped[id] = claudeReviewer.problem;
        process.stderr.write(`Skipping Claude reviewers: ${claudeReviewer.problem}.\n`);
      } else claudeReview = claudeReviewer.review;
    }
    const codex = needed.filter(({ provider }) => provider === "codex");
    let auth: Awaited<ReturnType<typeof subscription>> | undefined;
    if (codex.length > 0) {
      auth = await subscription(scratch);
      // Opening a session runs the included-usage gate, before anything is written or spent.
      const catalog = await Effect.runPromise(
        auth
          .session(NodePath.join(scratch, "catalog"), workspace, modelCatalog)
          .pipe(Effect.timeout("30 seconds")),
      );
      for (const { model, effort } of codex) {
        const offered = catalog.some(
          (entry) =>
            entry.model === model &&
            entry.supportedReasoningEfforts.some((option) => option.reasoningEffort === effort),
        );
        if (!offered) throw new Error(`The subscription does not offer ${model} at ${effort}.`);
      }
    }
    const runnable = needed.filter(({ id }) => skipped[id] === undefined);
    if (runnable.length === 0) throw new Error("No selected route can run.");

    const directory = NodePath.resolve(values.out);
    NodeFS.mkdirSync(NodePath.dirname(directory), { recursive: true });
    NodeFS.mkdirSync(directory, { mode: 0o700 });
    const head = NodeChildProcess.spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      windowsHide: true,
    }).stdout?.trim();
    const prompts = new Map(
      selected.map((entry) => [entry.id, reviewPrompt(parseDiff(readDiff(entry.id)))]),
    );
    const caseInputs = Object.fromEntries(
      selected.map((entry) => [
        entry.id,
        NodeCrypto.createHash("sha256")
          .update(JSON.stringify([entry, prompts.get(entry.id)]))
          .digest("hex"),
      ]),
    );
    const manifest = {
      repoHead: head ?? null,
      startedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      samples,
      routes: selectedRoutes,
      reviewers: needed,
      cases: selected.map(({ id }) => id),
      // Changes when a case, its diff or the review prompt does, which makes runs incomparable.
      inputsSha256: NodeCrypto.createHash("sha256")
        .update(JSON.stringify([selected, [...prompts.values()]]))
        .digest("hex"),
      // The same per case, so a comparison can leave out just the cases that changed.
      caseInputs,
    };
    NodeFS.writeFileSync(
      NodePath.join(directory, "manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    const results = NodePath.join(directory, "results.ndjson");
    NodeFS.writeFileSync(results, "");

    const rows: ReviewRow[] = [];
    const halted: Partial<Record<Reviewer["provider"], string>> = {};
    // Every reviewer finishes a case's sample before the next, so a cut run still compares routes.
    const jobs = Array.from({ length: samples }, (_, index) => index + 1).flatMap((sample) =>
      selected.flatMap((entry) => runnable.map((reviewer) => ({ sample, entry, reviewer }))),
    );
    const review = (job: (typeof jobs)[number], index: number) => {
      const { reviewer } = job;
      const input = {
        cwd: workspace,
        model: reviewer.model,
        effort: reviewer.effort,
        prompt: prompts.get(job.entry.id)!,
        timeoutSeconds,
      };
      return reviewer.provider === "codex"
        ? auth!.session(NodePath.join(scratch, `codex-${index}`), workspace, reviewInCodex(input))
        : // A failed call is a defect like a failed Codex turn; the cause is recorded below.
          Effect.promise(() => claudeReview!(input));
    };
    const record = (row: ReviewRow) => {
      rows.push(row);
      NodeFS.appendFileSync(results, `${JSON.stringify(row)}\n`);
      process.stderr.write(
        `${rows.length}/${jobs.length} ${row.caseId} ${row.reviewer} #${row.sample} ${row.status}\n`,
      );
    };
    await Effect.runPromise(
      Effect.forEach(
        jobs,
        (job, index) =>
          Effect.suspend(() => {
            if (halted[job.reviewer.provider] !== undefined) return Effect.void;
            const common = {
              caseId: job.entry.id,
              reviewer: job.reviewer.id,
              sample: job.sample,
            };
            return review(job, index).pipe(
              Effect.map(({ reply, tokens }): ReviewRow => {
                const findings = parseFindings(reply);
                return {
                  ...common,
                  status: findings === null ? "unparsed" : "ok",
                  findings: findings ?? [],
                  tokens,
                  reply,
                };
              }),
              Effect.catchCause((cause) => {
                const failure = Cause.squash(cause);
                const message = failure instanceof Error ? failure.message : String(failure);
                // Either refusal holds for every later call on the same account.
                if (isClaudeUsageStop(failure) || message.includes("included usage")) {
                  halted[job.reviewer.provider] = message;
                }
                return Effect.succeed<ReviewRow>({
                  ...common,
                  status: "error",
                  findings: [],
                  tokens: null,
                  error: message,
                });
              }),
              Effect.tap((row) => Effect.sync(() => record(row))),
              Effect.asVoid,
            );
          }),
        { concurrency, discard: true },
      ),
    );

    const summary = summarize({
      cases: selected,
      routes: selectedRoutes,
      rows,
      samples,
      skipped,
      caseInputs,
    });
    const comparison = baseline === undefined ? undefined : compare(summary, baseline);
    NodeFS.writeFileSync(
      NodePath.join(directory, "summary.json"),
      JSON.stringify(
        {
          generatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          repoHead: manifest.repoHead,
          inputsSha256: manifest.inputsSha256,
          halted,
          ...summary,
          ...(comparison === undefined ? {} : { comparison }),
        },
        null,
        2,
      ),
    );
    const text = report(summary, comparison);
    NodeFS.writeFileSync(NodePath.join(directory, "summary.md"), text);
    process.stdout.write(text);
    if (summary.attempts.ok === 0)
      throw new Error("No review returned findings that could be read.");
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}
