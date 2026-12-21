import type { HostPressureAgent } from "@t3tools/contracts";

import { formatBytes } from "../../lib/formatBytes";
import { tn } from "../../lib/i18n";

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : tn(agent.cpuCores, "{count} core", "{count} cores");
}
