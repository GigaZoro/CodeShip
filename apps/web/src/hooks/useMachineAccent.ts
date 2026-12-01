import { useAtomValue } from "@effect/atom-react";
import {
  applyMachineAccentOverride,
  machineAccent,
  type MachineAccent,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentPresentations } from "../state/presentation";
import { useClientSettings } from "./useSettings";

/** The accent the badge and the rail both draw: the automatic one unless the user picked another. */
export function useMachineAccent(environmentId: EnvironmentId, label: string): MachineAccent {
  const automatic =
    useAtomValue(environmentPresentations.machineAccentsAtom).get(environmentId) ??
    machineAccent(environmentId, label);
  const override = useClientSettings((settings) => settings.machineAccentOverrides[environmentId]);
  return applyMachineAccentOverride(automatic, override);
}
