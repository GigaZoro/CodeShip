/**
 * Groups tool calls into model steps for providers that do not name them.
 *
 * A model sees tool results only once every call it issued has settled, so a call that starts
 * while an earlier one is still open belongs to that step, and the first call after all have
 * settled starts the next one.
 */
export interface ToolStepTracker {
  /** The step of `callId`, assigned when the call is first seen. */
  readonly stepFor: (callId: string) => string;
  readonly settle: (callId: string) => void;
}

export function makeToolStepTracker(): ToolStepTracker {
  const stepByCall = new Map<string, string>();
  const open = new Set<string>();
  let current = 0;
  return {
    stepFor: (callId) => {
      const known = stepByCall.get(callId);
      if (known !== undefined) return known;
      if (open.size === 0) current += 1;
      const step = `step:${current}`;
      stepByCall.set(callId, step);
      open.add(callId);
      return step;
    },
    settle: (callId) => {
      open.delete(callId);
    },
  };
}
