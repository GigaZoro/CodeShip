import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { ProviderMachine, ProviderTarget } from "./providerTargets.logic";

/** Another machine's copy of the same provider, compared row by row when comparing is on. */
export interface PeerTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
}

const PeerTargetsKey = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      instanceId: ProviderInstanceId,
      label: Schema.String,
    }),
  ),
);
/** Atom families are keyed by a string, so the peers travel as JSON. */
export const encodePeerTargets = Schema.encodeSync(PeerTargetsKey);
export const decodePeerTargets = Schema.decodeSync(PeerTargetsKey);

/** The same provider on each other machine, matched by instance id as the Skills page does. */
export function peerTargets(
  target: ProviderTarget,
  others: ReadonlyArray<ProviderMachine<{ readonly label: string }>>,
): ReadonlyArray<PeerTarget> {
  return others.flatMap((other) =>
    other.targets
      .filter((candidate) => candidate.provider.instanceId === target.provider.instanceId)
      .map((candidate) => ({
        environmentId: candidate.environmentId,
        instanceId: candidate.provider.instanceId,
        label: other.machine.label,
      })),
  );
}
