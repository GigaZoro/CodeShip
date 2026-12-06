import { Link } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { t } from "~/i18n";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { artifactKey, artifactRouteOptions, useArtifacts } from "../artifacts/artifactsState";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

export function ThreadDetailsArtifacts({ environmentId, threadId }: ScopedThreadRef) {
  const { artifacts, refresh } = useArtifacts([environmentId]);
  useLiveRefresh(refresh, { key: `thread-details-artifacts:${environmentId}` });
  const published = artifacts.filter((artifact) => artifact.threadId === threadId);
  if (published.length === 0) return null;

  return (
    <ThreadDetailsSection headingId="thread-details-artifacts-heading" title={t("Artifacts")}>
      <ul className="flex flex-col">
        {published.map((artifact) => (
          <li key={artifactKey(artifact)}>
            <Link
              {...artifactRouteOptions(artifact)}
              className="flex min-h-8 items-center rounded-md px-2.5 py-1 text-sm underline decoration-muted-foreground underline-offset-2 [overflow-wrap:anywhere] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              {artifact.title.trim() || t("Untitled artifact")}
            </Link>
          </li>
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
