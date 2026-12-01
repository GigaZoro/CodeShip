import { useAtomValue } from "@effect/atom-react";
import { machineAccent, type MachineAccent } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentPresentations } from "../state/presentation";

/** The accent the badge and the rail both draw: the user's pick, else the automatic one. */
export function useMachineAccent(environmentId: EnvironmentId, label = ""): MachineAccent {
  return (
    useAtomValue(environmentPresentations.machineAccentsAtom).get(environmentId) ??
    machineAccent(environmentId, label)
  );
}
