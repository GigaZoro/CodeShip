import type { OrchestrationV2ReviewSubject } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { SupersededHeadGit } from "../git/supersededHead.ts";

const SHA = /^[0-9a-f]{40,64}$/;
const NAMED_PATHS = 5;

type Commit = Pick<OrchestrationV2ReviewSubject, "head" | "base">;

const named = (paths: ReadonlyArray<string>) =>
  paths.length <= NAMED_PATHS
    ? paths.join(", ")
    : `${paths.slice(0, NAMED_PATHS).join(", ")} and ${paths.length - NAMED_PATHS} more`;

/**
 * Why `candidate` is not `approved` rebased onto a later base, or undefined when it is. Its base
 * descends from the approved one, it does not keep the approved commit, it has no merge commit, and
 * its tree is git's three-way merge of the approved change onto its base except in the paths that
 * merge conflicts in. Anything git cannot answer is a problem, never a pass.
 */
export const rebaseReviewProblem = Effect.fn("reviewRebaseCheck.rebaseReviewProblem")(function* (
  /** Runs git in the reviewed checkout and reports its exit code. */
  git: SupersededHeadGit,
  approved: Commit,
  candidate: Commit,
) {
  const { head: approvedHead, base: approvedBase } = approved;
  const { head, base } = candidate;
  const unreadable = `Git could not compare ${head} with ${approvedHead} in the reviewed checkout.`;
  if (approvedBase === undefined) {
    return `The review that approved ${approvedHead} recorded no base on the main branch to compare a rebase with.`;
  }
  if (base === undefined) return `The base of ${head} on the main branch could not be read.`;
  if (![approvedHead, approvedBase, head, base].every((sha) => SHA.test(sha))) return unreadable;
  const isAncestor = (ancestor: string, descendant: string) =>
    git(["merge-base", "--is-ancestor", ancestor, descendant]).pipe(
      Effect.map((result) =>
        result?.exitCode === 0 ? true : result?.exitCode === 1 ? false : undefined,
      ),
    );

  if (base === approvedBase) {
    return `${head} is on ${base}, the base ${approvedHead} was approved on, so it is not a rebase onto a later one.`;
  }
  const later = yield* isAncestor(approvedBase, base);
  if (later === undefined) return unreadable;
  if (!later) {
    return `${head} is not on a later base: its base ${base} does not descend from ${approvedBase}, the base ${approvedHead} was approved on.`;
  }
  const onBase = yield* isAncestor(base, head);
  if (onBase === undefined) return unreadable;
  if (!onBase) {
    return `${head} does not descend from its base ${base}.`;
  }
  const keepsApproved = yield* isAncestor(approvedHead, head);
  if (keepsApproved === undefined) return unreadable;
  if (keepsApproved) {
    return `${head} still contains ${approvedHead}, so it adds to the approved change instead of rebasing it.`;
  }
  const merges = yield* git(["rev-list", "--merges", "--max-count=1", `${base}..${head}`]);
  const count = yield* git(["rev-list", "--count", "--max-count=1", `${base}..${head}`]);
  if (merges?.exitCode !== 0 || count?.exitCode !== 0) return unreadable;
  if (merges.stdout.trim() !== "") return `${head} has a merge commit on its base.`;
  if (!(Number(count.stdout.trim()) > 0)) return `${head} has no commits on its base ${base}.`;

  const prefix = yield* git(["rev-parse", "--show-prefix"]);
  if (prefix?.exitCode !== 0) return unreadable;
  let rootArgs: ReadonlyArray<string> = [];
  if (prefix.stdout.replace(/\r?\n$/, "") !== "") {
    // merge-tree --name-only prints paths relative to cwd, so run it at the repository root.
    const toplevel = yield* git(["rev-parse", "--show-toplevel"]);
    const root = toplevel?.exitCode === 0 ? toplevel.stdout.replace(/\r?\n$/, "") : "";
    if (root === "") return unreadable;
    rootArgs = ["-C", root];
  }

  // Exit 1 is a merge with conflicts, whose tree is still written; the paths follow the tree id.
  const merged = yield* git([
    ...rootArgs,
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    `--merge-base=${approvedBase}`,
    base,
    approvedHead,
  ]);
  if (merged === null || (merged.exitCode !== 0 && merged.exitCode !== 1)) return unreadable;
  const [tree, ...conflicted] = merged.stdout.split("\0").filter((entry) => entry !== "");
  if (tree === undefined || !SHA.test(tree)) return unreadable;
  // Plumbing diff-tree ignores diff.ignoreSubmodules and diff.relative and always outputs repo-root paths.
  const changed = yield* git([
    ...rootArgs,
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--name-only",
    "--no-renames",
    "-z",
    tree,
    head,
  ]);
  if (changed?.exitCode !== 0) return unreadable;
  const resolved = new Set(conflicted);
  const added = changed.stdout.split("\0").filter((entry) => entry !== "" && !resolved.has(entry));
  return added.length === 0
    ? undefined
    : `${head} changes ${named(added)} beyond ${approvedHead} replayed onto ${base}${resolved.size === 0 ? "" : " outside the paths that replay conflicts in"}.`;
});
