import * as Effect from "effect/Effect";

import type * as GitManager from "../git/GitManager.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { parkedRefPrefix } from "./ParkedWork.ts";
import {
  isAncestor,
  isBranchName,
  isCommit,
  readRemoteBranches,
  refreshRemoteBranch,
} from "./remoteBranches.ts";

/**
 * Where a chat's branch stands once its worktree folder is gone. `tip` is the commit that holds the
 * branch's work when one was found, so unlanded or unknown work can still be parked.
 */
export type MissingWorktreeBranch =
  | { readonly status: "landed" }
  | { readonly status: "unlanded"; readonly tip: string }
  | { readonly status: "unknown"; readonly tip: string | null; readonly detail: string };

export interface MissingWorktreeBranchInput {
  readonly repositoryPath: string;
  readonly branch: string | null;
  readonly threadId: string;
  readonly recordedTip: string | null;
  readonly repositoryKey: string | null;
  readonly remoteName?: string;
}

interface Dependencies {
  readonly driver: GitVcsDriver.GitVcsDriver["Service"];
  readonly branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"];
}

const unknown = (tip: string | null, detail: string): MissingWorktreeBranch => ({
  status: "unknown",
  tip,
  detail,
});

/** Each surviving tip needs positive delivery evidence. A reused branch may hide an older pin. */
export const checkMissingWorktreeBranch = Effect.fn("checkMissingWorktreeBranch")(function* (
  input: MissingWorktreeBranchInput,
  { driver, branchPullRequest }: Dependencies,
) {
  const cwd = input.repositoryPath;
  const { branch } = input;
  if (branch !== null && !isBranchName(branch)) {
    return unknown(null, "the recorded branch name is not valid");
  }
  const tips = new Set<string>();
  if (input.recordedTip !== null) {
    if (!isCommit(input.recordedTip)) return unknown(null, "the recorded tip is not a commit id");
    tips.add(input.recordedTip);
  }
  const prefix = parkedRefPrefix(input.threadId);
  const pins = yield* driver
    .execute({
      operation: "checkMissingWorktreeBranch.pins",
      cwd,
      args: ["for-each-ref", "--count=17", "--format=%(objectname) %(refname) %(symref)", prefix],
    })
    .pipe(Effect.result);
  if (pins._tag === "Failure" || pins.success.stdoutTruncated || pins.success.stderr.trim()) {
    return unknown(null, "reading retained tips failed");
  }
  for (const line of pins.success.stdout.trim().split(/\r?\n/)) {
    if (!line) continue;
    const [tip, ref, symbolic] = line.split(" ");
    if (!tip || !isCommit(tip) || ref !== `${prefix}${tip}` || symbolic || tips.size >= 16) {
      return unknown(null, "the retained tips are ambiguous");
    }
    tips.add(tip);
  }
  const branchRef = branch === null ? null : `refs/heads/${branch}`;
  const revParse = (revision: string) =>
    driver
      .execute({
        operation: "checkMissingWorktreeBranch.revParse",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`],
        allowNonZeroExit: true,
      })
      .pipe(Effect.result);
  if (branchRef !== null) {
    const local = yield* revParse(branchRef);
    if (
      local._tag === "Failure" ||
      (local.success.exitCode !== 0 && local.success.exitCode !== 1)
    ) {
      return unknown(null, "reading the local branch failed");
    }
    if (local.success.exitCode === 0) tips.add(local.success.stdout.trim());
  }
  // When the comparison fails, only a single known tip can be parked without choosing between them.
  const unresolved = (detail: string) => unknown(tips.size === 1 ? [...tips][0]! : null, detail);
  if (branchRef === null && tips.size === 0) return unresolved("no recorded branch or tip");

  const remote = yield* driver.resolvePrimaryRemoteName(cwd).pipe(Effect.result);
  if (remote._tag === "Failure") return unresolved("the repository has no primary remote");
  const remoteName = remote.success;
  if (input.remoteName !== undefined && remoteName !== input.remoteName) {
    return unknown(null, "the project remote has changed");
  }
  const listed = yield* readRemoteBranches(driver, {
    cwd,
    remoteName,
    branches: branch === null ? [] : [branch],
  }).pipe(Effect.result);
  if (listed._tag === "Failure") return unresolved("listing the remote branch failed");
  const { defaultBranch, defaultTip, tips: remoteTips } = listed.success;
  const remoteTip = branch === null ? undefined : remoteTips.get(branch);
  if (remoteTip !== undefined && branch !== null && !tips.has(remoteTip)) {
    if (!isCommit(remoteTip)) return unknown(null, "invalid remote tip");
    const fetched = yield* refreshRemoteBranch(driver, {
      cwd,
      remoteName,
      remoteBranch: branch,
    }).pipe(Effect.result);
    if (fetched._tag === "Failure") return unknown(null, "fetching the remote branch failed");
    const tracked = yield* revParse(`refs/remotes/${remoteName}/${branch}`);
    if (
      tracked._tag === "Failure" ||
      tracked.success.exitCode !== 0 ||
      tracked.success.stdout.trim() !== remoteTip
    ) {
      return unknown(null, "the remote branch changed while checking");
    }
    tips.add(remoteTip);
  }
  if (tips.size === 0) return unresolved("no branch or retained tip was found");
  if (!defaultBranch || !isBranchName(defaultBranch) || !defaultTip || !isCommit(defaultTip)) {
    return unresolved("no verified default branch to compare with");
  }
  const refreshed = yield* refreshRemoteBranch(driver, {
    cwd,
    remoteName,
    remoteBranch: defaultBranch,
  }).pipe(Effect.result);
  if (refreshed._tag === "Failure") return unresolved("refreshing the default branch failed");
  const target = yield* revParse(`refs/remotes/${remoteName}/${defaultBranch}`);
  if (
    target._tag === "Failure" ||
    target.success.exitCode !== 0 ||
    target.success.stdout.trim() !== defaultTip
  ) {
    return unresolved("the default branch changed while checking");
  }

  let unlanded: string | null = null;
  for (const tip of tips) {
    if (!isCommit(tip)) return unknown(null, "invalid branch tip");
    const landed = yield* isAncestor(driver, { cwd, commit: tip, tip: defaultTip }).pipe(
      Effect.result,
    );
    if (landed._tag === "Failure") return unresolved("comparing with the default branch failed");
    if (landed.success) continue;
    if (unlanded !== null) return unknown(null, "multiple tips remain outside the default branch");
    unlanded = tip;
  }
  if (unlanded === null) return { status: "landed" } as const;

  // A squash merge leaves the tip off the default branch. Only its exact target and head count.
  if (branch !== null && input.repositoryKey !== null) {
    const pullRequest = yield* branchPullRequest({ cwd, branch }, { refresh: true }).pipe(
      Effect.result,
    );
    if (pullRequest._tag === "Failure") return unknown(unlanded, "reading the pull request failed");
    const pr = pullRequest.success;
    if (
      pr?.state === "merged" &&
      pr.headSha === unlanded &&
      pr.headRef === branch &&
      pr.baseRef === defaultBranch &&
      pr.repositoryKey !== null &&
      sourceControlDefinitions.canonicalRepositoryKey(pr.repositoryKey) ===
        sourceControlDefinitions.canonicalRepositoryKey(input.repositoryKey)
    ) {
      return { status: "landed" } as const;
    }
  }
  return { status: "unlanded", tip: unlanded } as const;
});
