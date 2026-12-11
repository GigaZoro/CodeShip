import type { OrchestrationV2ReviewSubject } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { ReviewGit } from "./reviewCarryForward.ts";

const SHA = /^[0-9a-f]{40,64}$/;

/** What a review of this checkout is recorded against; undefined when it has no readable HEAD. */
export const probeReviewedCheckout = Effect.fn("reviewProbe.probeReviewedCheckout")(function* (
  git: ReviewGit,
  baseRef: string | undefined,
  pinnedHead?: string,
) {
  const sha = (args: ReadonlyArray<string>) =>
    git(args).pipe(
      Effect.map((output) => {
        const value = output?.trim();
        return value !== undefined && SHA.test(value) ? value : undefined;
      }),
    );
  const head = pinnedHead ?? (yield* sha(["rev-parse", "HEAD"]));
  if (head === undefined) return undefined;
  const base = baseRef === undefined ? undefined : yield* sha(["merge-base", baseRef, head]);
  const tree = yield* sha(["rev-parse", `${head}^{tree}`]);
  const branch =
    pinnedHead === undefined
      ? (yield* git(["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim()
      : undefined;
  return {
    head,
    ...(base === undefined ? {} : { base }),
    ...(tree === undefined ? {} : { tree }),
    ...(branch ? { branch } : {}),
  } satisfies OrchestrationV2ReviewSubject;
});
