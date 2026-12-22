import type { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";

type EffectType = OrchestrationEffectRequestV2["type"];

export interface EffectTypePolicy {
  readonly processLoss: "replay" | "retire";
  readonly deliverBeforeDetach: boolean;
  readonly lane: "thread" | "title";
  readonly slowClass: "normal" | "start" | "title";
  /** Process deaths consume the same finite attempt budget as reported failures. */
  readonly maxAttempts: number;
  readonly timeoutSeconds: number;
}

const replay = {
  processLoss: "replay",
  deliverBeforeDetach: false,
  lane: "thread",
  slowClass: "normal",
  maxAttempts: 5,
  timeoutSeconds: 300,
} as const;
const retire = { ...replay, processLoss: "retire" } as const;
const control = { ...retire, deliverBeforeDetach: true, timeoutSeconds: 90 } as const;
// A large transcript alone may need 60 awake minutes to resume. Leave room for the other steps.
const start = { ...retire, slowClass: "start", timeoutSeconds: 90 * 60 } as const;

export const EFFECT_TYPE_POLICY = {
  "provider-runtime.continue": replay,
  "provider-session.detach": replay,
  "provider-session.apply-model-selection": retire,
  "provider-session.apply-thread-title": retire,
  "provider-turn.start": start,
  "workspace.prepare": { ...retire, timeoutSeconds: 30 * 60 },
  "provider-turn.interrupt": control,
  "provider-turn.steer": control,
  "provider-turn.restart": start,
  "steer.delivery.reconcile": replay,
  "runtime-request.respond": control,
  "provider-thread.rollback": replay,
  "checkpoint.capture": replay,
  "scheduled-tasks.cleanup": replay,
  "terminal.cleanup": replay,
  "preview.cleanup": replay,
  "attachment.cleanup": replay,
  "thread-content.purge": replay,
  "thread-title.generate": { ...replay, lane: "title", slowClass: "title" },
  "delegated-tasks.stop": { ...replay, timeoutSeconds: 30 },
} as const satisfies Record<EffectType, EffectTypePolicy>;

export function effectTypesMatching(predicate: (policy: EffectTypePolicy) => boolean) {
  return (Object.keys(EFFECT_TYPE_POLICY) as EffectType[]).filter((type) =>
    predicate(EFFECT_TYPE_POLICY[type]),
  );
}
