import type { EnvironmentId } from "@t3tools/contracts";

import { machineIdentityRail, projectIdentityRail, type IdentityRailMark } from "../identityRail";
import { useEnvironmentConnectionSummary } from "../state/environments";
import type { ProjectFaviconProject } from "../components/ProjectFavicon";
import { useMachineAccent } from "./useMachineAccent";
import { useClientSettings } from "./useSettings";

/** The rail for a thread's machine or project, or null when the setting is off. */
export function useIdentityRail(
  environmentId: EnvironmentId,
  project: Pick<ProjectFaviconProject, "title" | "projectIcon"> | null,
): IdentityRailMark | null {
  const mode = useClientSettings((settings) => settings.identityRail);
  const machineLabel = useEnvironmentConnectionSummary(environmentId)?.environmentLabel ?? "";
  const accent = useMachineAccent(environmentId, machineLabel);
  if (mode === "machine") return machineIdentityRail(accent);
  if (mode === "project" && project !== null) {
    const icon = project.projectIcon;
    return projectIdentityRail({
      projectTitle: project.title,
      projectIconColor: icon && "color" in icon ? icon.color : null,
    });
  }
  return null;
}
