import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** Runs git in a task's checkout: its stdout on exit 0, null on any other end. */
export type SupersededHeadGit = (args: ReadonlyArray<string>) => Effect.Effect<string | null>;

/** How often the server asks whether a running check's or review's branch was pushed past it. */
export const PUSH_POLL_INTERVAL = Duration.seconds(15);

const SHA = /^[0-9a-f]{40,64}$/;

/**
 * The pushed tip of `branch` that builds on `head`, or undefined. Only the same-named branch on a
 * remote counts, as the checkout last saw it (a push or fetch moves it), so a landing on another
 * branch or a push of `head` itself leaves the task alone, and so does a rewrite that dropped it.
 */
export const pushedPast = Effect.fn("supersededHead.pushedPast")(function* (
  git: SupersededHeadGit,
  input: { readonly branch: string; readonly head: string },
) {
  const listed = yield* git([
    "for-each-ref",
    "--format=%(objectname)",
    `refs/remotes/*/${input.branch}`,
  ]);
  const tips = new Set((listed ?? "").split(/\r?\n/).filter((tip) => SHA.test(tip)));
  tips.delete(input.head);
  for (const tip of tips) {
    if ((yield* git(["merge-base", "--is-ancestor", input.head, tip])) !== null) return tip;
  }
  return undefined;
});

/** Why a check or review bound to `oldHead` was cancelled, as its thread shows it. */
export function supersededHeadReason(
  input: {
    readonly kind: "check" | "review";
    readonly oldHead: string;
    readonly newHead: string;
  } & ({ readonly supersededBy: string } | { readonly pushedBranch: string }),
): string {
  const moved = `HEAD moved from ${input.oldHead.slice(0, 12)} to ${input.newHead.slice(0, 12)}`;
  return "supersededBy" in input
    ? `Superseded: ${moved}, and task ${input.supersededBy} runs this ${input.kind} on the new HEAD.`
    : `Superseded: ${moved} when ${input.pushedBranch} was pushed, so this ${input.kind} no longer answers for the branch.`;
}
