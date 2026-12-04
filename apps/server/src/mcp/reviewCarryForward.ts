import { Effect } from "effect";

/** Runs git in the reviewed checkout; null when git fails, which is never read as "unchanged". */
export type ReviewGit = (args: ReadonlyArray<string>) => Effect.Effect<string | null>;

export type ReviewCarryDecision =
  /** The patch under review is the one an answered round already saw, on a base nothing relevant moved on. */
  | { readonly kind: "carry"; readonly rebased: boolean }
  /** Only part of the patch is new: the reviewer reads `git diff from..head`. */
  | { readonly kind: "delta"; readonly from: string }
  /** The patch is the same, but main moved files it touches or imports, so it needs a fresh look. */
  | { readonly kind: "interface"; readonly files: ReadonlyArray<string> }
  | { readonly kind: "full" };

const done = (decision: ReviewCarryDecision) => decision;

const MAX_COMPARED_FILES = 200;
const MAX_FILE_BYTES = 256 * 1024;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|cs|py|go|rs|java|kt|swift)$/;

const lines = (output: string | null) =>
  output === null ? null : output.split("\n").filter((line) => line !== "");

/** The module name an import of this file would carry: `a/b/Thing.test.ts` is `Thing.test`. */
const importStem = (file: string) => file.slice(file.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");

/**
 * Whether `head` is the change `reviewed` already got: a rebase counts only when every commit has
 * a patch-equivalent twin (`git cherry`) and no file main changed is touched or imported either way.
 * It does not prove CI is green on the commit.
 */
const decide = Effect.fn("reviewCarryForward.decide")(function* (input: {
  readonly git: ReviewGit;
  readonly reviewed: string;
  readonly head: string;
  /** The ref the change is based on, such as origin/main. */
  readonly baseRef: string;
}) {
  const { git, reviewed, head, baseRef } = input;
  if (reviewed === head) return done({ kind: "carry", rebased: false });

  const ancestor = (yield* git(["merge-base", reviewed, head]))?.trim();
  const baseNow = (yield* git(["merge-base", baseRef, head]))?.trim();
  if (!ancestor || !baseNow) return done({ kind: "full" });

  const dropped = lines(yield* git(["cherry", head, reviewed, ancestor]));
  const added = lines(yield* git(["cherry", reviewed, head, baseNow]));
  if (dropped === null || added === null) return done({ kind: "full" });
  if (dropped.some((line) => line.startsWith("+")) || added.some((line) => line.startsWith("+"))) {
    // Reviewing from the old head keeps a later round to the delta, as the review rule asks.
    return done(
      dropped.some((line) => line.startsWith("+"))
        ? { kind: "full" }
        : { kind: "delta", from: reviewed },
    );
  }

  const moved = lines(yield* git(["diff", "--name-only", ancestor, baseNow]));
  if (moved === null || moved.length > MAX_COMPARED_FILES) return done({ kind: "full" });
  if (moved.length === 0) return done({ kind: "carry", rebased: true });

  const mine = lines(yield* git(["diff", "--name-only", baseNow, head]));
  if (mine === null || mine.length > MAX_COMPARED_FILES) return done({ kind: "full" });

  const touched = moved.filter((file) => mine.includes(file));
  const readAt = (file: string) =>
    git(["show", `${head}:${file}`]).pipe(
      Effect.map((content) => (content === null ? "" : content.slice(0, MAX_FILE_BYTES))),
    );
  const related = new Set(touched);
  const mineStems = new Set(mine.filter((file) => CODE_FILE.test(file)).map(importStem));
  const movedStems = new Set(moved.filter((file) => CODE_FILE.test(file)).map(importStem));
  const mentions = (content: string, stems: ReadonlySet<string>) =>
    [...stems].some((stem) =>
      new RegExp(`[/"'.]${escapeRegExp(stem)}(?:["'.]|$)`, "m").test(content),
    );
  for (const file of moved.filter((file) => CODE_FILE.test(file) && !related.has(file))) {
    if (mentions(yield* readAt(file), mineStems)) related.add(file);
  }
  for (const file of mine.filter((file) => CODE_FILE.test(file))) {
    if (mentions(yield* readAt(file), movedStems)) related.add(file);
  }
  return done(
    related.size === 0
      ? { kind: "carry", rebased: true }
      : { kind: "interface", files: [...related].toSorted() },
  );
});

export const decideReviewCarry = (
  input: Parameters<typeof decide>[0],
): Effect.Effect<ReviewCarryDecision> => decide(input);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
