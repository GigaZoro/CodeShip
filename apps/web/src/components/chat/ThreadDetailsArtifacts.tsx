import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Link } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { t } from "~/i18n";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { artifactKey, artifactRouteOptions, useArtifacts } from "../artifacts/artifactsState";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { THREAD_DETAILS_PRIMARY_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

export function ThreadDetailsArtifacts({ environmentId, threadId }: ScopedThreadRef) {
  const { artifacts, failedEnvironmentIds, isLoading, refresh } = useArtifacts(
    [environmentId],
    threadId,
  );
  useLiveRefresh(refresh, {
    key: `thread-details-artifacts:${scopedThreadKey({ environmentId, threadId })}`,
  });
  const failed = failedEnvironmentIds.length > 0;
  if (artifacts.length === 0 && !failed && !isLoading) return null;

  return (
    <ThreadDetailsSection headingId="thread-details-artifacts-heading" title={t("Artifacts")}>
      {failed ? (
        <Alert variant="error" role="status">
          <AlertDescription>{t("Couldn't load artifacts.")}</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={refresh} data-ui-usage="artifacts.retry">
              {t("Retry")}
            </Button>
          </AlertAction>
        </Alert>
      ) : isLoading && artifacts.length === 0 ? (
        <p role="status" className="px-2.5 text-xs text-muted-foreground">
          {t("Loading artifacts...")}
        </p>
      ) : null}
      {artifacts.length > 0 ? (
        <ul className="flex flex-col">
          {artifacts.map((artifact) => (
            <li key={artifactKey(artifact)}>
              <Link
                {...artifactRouteOptions(artifact)}
                data-ui-usage="artifacts.open"
                className={`${THREAD_DETAILS_PRIMARY_CLASS} flex min-h-8 items-center rounded-md px-2.5 py-1 underline decoration-muted-foreground underline-offset-2 [overflow-wrap:anywhere] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset`}
              >
                {artifact.title.trim() || t("Untitled artifact")}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </ThreadDetailsSection>
  );
}
