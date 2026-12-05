/** Why a check or review bound to `oldHead` was cancelled, as its thread shows it. */
export function supersededHeadReason(input: {
  readonly kind: "check" | "review";
  readonly oldHead: string;
  readonly newHead: string;
  readonly supersededBy: string;
}): string {
  return `Superseded: HEAD moved from ${input.oldHead.slice(0, 12)} to ${input.newHead.slice(0, 12)}, and task ${input.supersededBy} runs this ${input.kind} on the new HEAD.`;
}
