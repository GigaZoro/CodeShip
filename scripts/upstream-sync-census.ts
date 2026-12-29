#!/usr/bin/env node

/**
 * What the next upstream sync faces, as JSON: how its conflicts grow with the number of upstream commits it takes. It
 * changes no ref, index or worktree, and it does not fetch: run `git fetch origin main` and `git fetch upstream main`
 * first.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import { CliOutput, Command } from "effect/cli";

import {
  furthestPointUnderBudget,
  openUpstreamProbe,
  pendingUpstreamCommits,
  probeGitLines,
  probeMerges,
  resolveRefs,
  UpstreamProbeError,
  type UpstreamProbe,
} from "./lib/upstream-sync-probe.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const TRANCHE_SIZES = [50, 100, 200, 300, 500];
/** The conflicted files one sync run can resolve with care. */
const TRANCHE_BUDGET_FILES = 25;

const trancheConflicts = Effect.fn("upstreamCensus.trancheConflicts")(function* (
  probe: UpstreamProbe,
  pending: ReadonlyArray<string>,
  forks: { readonly atMergeBase: string; readonly now: string },
) {
  const tranches = TRANCHE_SIZES.filter((commits) => commits <= pending.length).map((commits) => ({
    commits,
    upstreamCommit: pending[commits - 1]!,
  }));
  const mergesInto = (ours: string) =>
    probeMerges(
      probe,
      tranches.map(({ upstreamCommit: theirs }) => ({ ours, theirs })),
    );
  const atMergeBase = yield* mergesInto(forks.atMergeBase);
  const now = yield* mergesInto(forks.now);
  return tranches.map((tranche, index) => ({
    ...tranche,
    conflictFiles: {
      forkAtMergeBase: atMergeBase[index]!.conflicts.length,
      forkNow: now[index]!.conflicts.length,
    },
  }));
});

/**
 * The earliest commit on `fork`'s first-parent line that contains `mergeBase`: `mergeBase` itself when it sits on that
 * line, or the merge commit that brought it in (directly or through a side branch).
 */
const forkAtMergeBaseCommit = Effect.fn("upstreamCensus.forkAtMergeBase")(function* (
  probe: UpstreamProbe,
  fork: string,
  mergeBase: string,
) {
  if (fork === mergeBase) return mergeBase;
  const firstParents = (yield* probeGitLines(probe, [
    "rev-list",
    "--first-parent",
    "--parents",
    `${mergeBase}..${fork}`,
  ])).map((line) => line.split(" "));
  if (firstParents.at(-1)?.[1] === mergeBase) return mergeBase;
  // `--first-parent --ancestry-path` drops syncs merged through a side branch; inspect full ancestry instead.
  const descendants = new Set(
    yield* probeGitLines(probe, ["rev-list", "--ancestry-path", `${mergeBase}..${fork}`]),
  );
  const landed = firstParents.findLast(([commit = ""]) => descendants.has(commit))?.[0];
  if (landed === undefined) {
    return yield* new UpstreamProbeError({
      step: "git rev-list",
      exitCode: null,
      cause: new Error(`no first-parent commit of ${fork} contains merge-base ${mergeBase}`),
    });
  }
  return landed;
});

export const census = Effect.fn("upstreamCensus.census")(function* (cwd: string) {
  const [fork = "", upstream = ""] = yield* resolveRefs(cwd, [
    "refs/remotes/origin/main",
    "refs/remotes/upstream/main",
  ]);
  const probe = yield* openUpstreamProbe(cwd);
  const [mergeBase = ""] = yield* probeGitLines(probe, ["merge-base", fork, upstream]);
  const forkAtMergeBase = yield* forkAtMergeBaseCommit(probe, fork, mergeBase);
  const pending = yield* pendingUpstreamCommits(probe, fork, upstream);

  // One after the other, so that the search finds the merges the tranches made.
  const tranches = yield* trancheConflicts(probe, pending, {
    atMergeBase: forkAtMergeBase,
    now: fork,
  });
  const { allConflicts, point } = yield* furthestPointUnderBudget(
    probe,
    fork,
    pending,
    TRANCHE_BUDGET_FILES,
  );
  return {
    measuredAt: DateTime.formatIso(yield* DateTime.now),
    commits: { fork, forkAtMergeBase, upstream, mergeBase },
    pendingCommits: pending.length,
    pendingConflictFiles: allConflicts.length,
    tranches,
    furthestUnderBudget: point && {
      budgetFiles: TRANCHE_BUDGET_FILES,
      commits: point.commits,
      upstreamCommit: point.commit,
      conflictFiles: point.conflicts.length,
    },
  };
});

const upstreamSyncCensusCli = Command.make("upstream-sync-census").pipe(
  Command.withDescription("Print what the next upstream sync faces as JSON, changing nothing."),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const [duration, result] = yield* Effect.timed(census(yield* HostProcess.WorkingDirectory));
      const seconds = Math.round(Duration.toSeconds(duration));
      yield* Console.log(yield* encodeJson({ seconds, ...result }));
    }).pipe(Effect.scoped, Effect.tapCause(Effect.logError)),
  ),
);

const stderrPresenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation" || (event._tag === "Help" && event.reason === "Implicit")
      ? Effect.gen(function* () {
          const formatter = yield* CliOutput.Formatter;
          yield* Console.error(formatter.formatHelpDoc(event.helpDoc));
          if (event._tag === "InvalidInvocation") {
            yield* Console.error(formatter.formatErrors(event.errors));
          }
        })
      : CliOutput.defaultPresenter.present(event),
});

if (import.meta.main) {
  Command.run(upstreamSyncCensusCli, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, Layer.succeed(Logger.LogToStderr, true), stderrPresenter),
    ),
    // Stdout is the JSON alone; logs, invalid invocations, and runtime failures go to stderr.
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
