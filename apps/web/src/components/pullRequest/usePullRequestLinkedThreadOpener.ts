import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, PullRequestLinkedThreadsResult } from "@t3tools/contracts";

import { openCommandPalette } from "~/commandPaletteBus";
import { useAnyEnvironmentHiding, useEnvironmentThreadRefs } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * What "Open linked thread" does: a single linked thread opens directly, several go to the
 * command palette search for the pull request, which lists them as a picker. Threads the tag
 * filter hides are not counted, the same as the thread count beside the pull request.
 */
export function usePullRequestLinkedThreadOpener({
  environmentId,
  url,
  threads,
}: {
  environmentId: EnvironmentId;
  url: string;
  threads: PullRequestLinkedThreadsResult["threads"] | undefined;
}) {
  const navigate = useNavigate();
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const visible = visibleLinkedThreads(
    threads ?? [],
    environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const only = visible.length === 1 ? visible[0]! : null;
  return {
    count: visible.length,
    open: () => {
      if (only !== null) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, only.id)),
        });
        return;
      }
      openCommandPalette({ query: url, linkedThreads: { environmentId, threads: visible } });
    },
  };
}
