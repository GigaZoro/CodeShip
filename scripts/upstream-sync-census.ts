#!/usr/bin/env node

/**
 * What the next upstream sync faces, as JSON: how conflicts grow with the tranche, how often upstream's checks answer,
 * and where the pain is. It changes no ref, index or worktree, and it does not fetch: run `git fetch origin main` and
 * `git fetch upstream main` first.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";

import { gitPaths } from "./lib/cached-tests.ts";
import {
  furthestPointUnderBudget,
  openUpstreamProbe,
  pendingUpstreamCommits,
  probeGit,
  probeGitLines,
  probeMerges,
  resolveCommits,
  settledGreenAnchor,
  structuralCommits,
  upstreamCommits,
  type MergeProbe,
  type UpstreamCommit,
  type UpstreamProbe,
} from "./lib/upstream-sync-probe.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isoTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const TRANCHE_SIZES = [50, 100, 200, 300, 500];
const CHECKED_COMMITS = 300;
const HOT_FILES = 30;
const RECENT_DAYS = 30;
/** `--since` stops at the first older commit, and dates do not always follow the order of commits. */
const RECENT_ONLY = `--since-as-filter=${RECENT_DAYS}.days`;
/** The conflicted files one sync run can resolve with care. */
const TRANCHE_BUDGET_FILES = 25;

const ratio = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 1000) / 1000;

export interface HotFile {
  readonly file: string;
  readonly forkChangedLines: number;
  readonly upstreamTouches: number;
  readonly score: number;
}

/** `numstat`: `git diff --numstat -z --no-renames` of the files the fork still has. `touched`: each upstream commit's files, one after another. */
export function hotFiles(numstat: ReadonlyArray<string>, touched: ReadonlyArray<string>) {
  const touches = new Map<string, number>();
  for (const file of touched) touches.set(file, (touches.get(file) ?? 0) + 1);
  return numstat
    .flatMap((entry): ReadonlyArray<HotFile> => {
      const [, added = "", deleted = "", file = ""] = /^(\S+)\t(\S+)\t([^]+)$/.exec(entry) ?? [];
      const upstreamTouches = touches.get(file) ?? 0;
      // Git counts no lines for a binary file and prints "-".
      const forkChangedLines = (Number(added) || 0) + (Number(deleted) || 0);
      const score = forkChangedLines * upstreamTouches;
      return score === 0 ? [] : [{ file, forkChangedLines, upstreamTouches, score }];
    })
    .toSorted((left, right) => right.score - left.score || (left.file < right.file ? -1 : 1))
    .slice(0, HOT_FILES);
}

const trancheConflicts = Effect.fn("upstreamCensus.trancheConflicts")(function* (
  probe: UpstreamProbe,
  pending: ReadonlyArray<string>,
  forks: { readonly atMergeBase: string; readonly now: string },
  mergeBase: string,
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
  const deletedByFork = new Set(
    gitPaths(
      yield* probeGit(probe, [
        "diff",
        "--name-only",
        "-z",
        // A file the fork renamed is not gone. The limit is the one a merge has.
        "-M",
        "-l7000",
        "--diff-filter=D",
        mergeBase,
        forks.now,
      ]),
    ),
  );
  // Upstream keeps changing a file the fork deleted, maybe under a new name: a conflict in every merge, with nothing to
  // read. A file of the fork's own at that new name brings a conflict of its own.
  const countDeletedByFork = ({ conflicts, conflictPaths }: MergeProbe) =>
    conflicts.filter((file) => {
      const naming = conflictPaths.filter((paths) => paths.includes(file));
      return naming.length > 0 && naming.every((paths) => paths.some((p) => deletedByFork.has(p)));
    }).length;
  return tranches.map((tranche, index) => ({
    ...tranche,
    conflictFiles: {
      forkAtMergeBase: atMergeBase[index]!.conflicts.length,
      forkNow: now[index]!.conflicts.length,
      forkNowDeletedByFork: countDeletedByFork(now[index]!),
    },
  }));
});

function checkRates(commits: ReadonlyArray<UpstreamCommit>) {
  const count = (state: UpstreamCommit["checks"]) =>
    commits.filter(({ checks }) => checks === state).length;
  const withChecks = commits.length - count("none");
  return {
    commits: commits.length,
    withChecks,
    green: count("green"),
    failed: count("failed"),
    pending: count("pending"),
    coverage: ratio(withChecks, commits.length),
    greenRate: ratio(count("green"), withChecks),
  };
}

export const census = Effect.fn("upstreamCensus.census")(function* (cwd: string) {
  // The short names could mean a local branch or a tag.
  const [fork = "", upstream = ""] = yield* resolveCommits(cwd, [
    "refs/remotes/origin/main",
    "refs/remotes/upstream/main",
  ]);
  const probe = yield* openUpstreamProbe(cwd);
  const [mergeBase = ""] = yield* probeGitLines(probe, ["merge-base", fork, upstream]);
  // The sync that brought the merge base in is the fork as it stood there, with its own changes.
  const sinceMergeBase = yield* probeGitLines(probe, [
    "rev-list",
    "--first-parent",
    "--ancestry-path",
    `${mergeBase}..${fork}`,
  ]);
  const forkAtMergeBase = sinceMergeBase.at(-1) ?? fork;
  const pending = yield* pendingUpstreamCommits(probe, fork, upstream);

  const measured = yield* Effect.all(
    {
      tranches: trancheConflicts(
        probe,
        pending,
        { atMergeBase: forkAtMergeBase, now: fork },
        mergeBase,
      ),
      underBudget: furthestPointUnderBudget(probe, fork, pending, TRANCHE_BUDGET_FILES),
      // One after the other, so that the second finds the answers of the first.
      github: Effect.all({
        checked: upstreamCommits(probe, upstream, { limit: CHECKED_COMMITS }),
        settled: settledGreenAnchor(probe, fork, upstream),
      }),
      structural: structuralCommits(probe, `${fork}..${upstream}`),
      recent: probeGitLines(probe, [
        "rev-list",
        "--first-parent",
        "--count",
        RECENT_ONLY,
        upstream,
      ]),
      forkChanges: probeGit(probe, [
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--diff-filter=d",
        mergeBase,
        fork,
      ]),
      touched: probeGit(probe, [
        "log",
        "--first-parent",
        "--diff-merges=first-parent",
        "--no-renames",
        "-z",
        "--name-only",
        "--format=",
        RECENT_ONLY,
        upstream,
      ]),
    },
    { concurrency: 3 },
  );
  const now = yield* Clock.currentTimeMillis;
  const { allConflicts, point } = measured.underBudget;
  const { anchor, searched } = measured.github.settled;
  return {
    measuredAt: isoTime(now),
    commits: { fork, forkAtMergeBase, upstream, mergeBase },
    pendingCommits: pending.length,
    pendingConflictFiles: allConflicts.length,
    upstreamCommitsPerDay: Math.round(Number(measured.recent[0]) / RECENT_DAYS),
    tranches: measured.tranches,
    furthestUnderBudget: point && {
      budgetFiles: TRANCHE_BUDGET_FILES,
      commits: point.commits,
      upstreamCommit: point.commit,
      conflictFiles: point.conflicts.length,
    },
    upstreamChecks: checkRates(measured.github.checked),
    settledGreenAnchor: {
      searchedCommits: searched.length,
      anchor: anchor && {
        upstreamCommit: anchor.sha,
        committedAt: isoTime(anchor.committedAt),
        checks: anchor.checks,
        commitsBehindUpstream: searched.indexOf(anchor),
      },
    },
    structuralCommits: measured.structural
      .map((commit) => ({ pendingPosition: pending.indexOf(commit.sha) + 1, ...commit }))
      .toSorted((left, right) => left.pendingPosition - right.pendingPosition),
    hotFiles: hotFiles(gitPaths(measured.forkChanges), gitPaths(measured.touched)),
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

if (import.meta.main) {
  Command.run(upstreamSyncCensusCli, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(Logger.LogToStderr, true))),
    // Stdout is the JSON alone, and the runtime's own report of a failure goes there.
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
