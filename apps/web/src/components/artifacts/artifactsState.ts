import { useAtomValue } from "@effect/atom-react";
import {
  ORCHESTRATION_V2_HTML_RENDER_LIST_MAX,
  type EnvironmentId,
  type OrchestrationV2HtmlRenderListItem,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { orchestrationEnvironment } from "~/state/orchestration";

export interface Artifact extends OrchestrationV2HtmlRenderListItem {
  readonly environmentId: EnvironmentId;
}

export const artifactKey = (artifact: Pick<Artifact, "environmentId" | "attachmentId">) =>
  `${artifact.environmentId}:${artifact.attachmentId}`;

export const artifactRouteOptions = (
  artifact: Pick<Artifact, "environmentId" | "attachmentId">,
) => ({
  to: "/artifacts" as const,
  search: { environmentId: artifact.environmentId, page: artifact.attachmentId },
});

const rendersAtom = (environmentId: EnvironmentId, threadId?: ThreadId) =>
  orchestrationEnvironment.htmlRenders({
    environmentId,
    input: {
      limit: ORCHESTRATION_V2_HTML_RENDER_LIST_MAX,
      ...(threadId === undefined ? {} : { threadId }),
    },
  });

const rendersByEnvironmentAtom = environmentAtomList("web:artifacts", rendersAtom);
const rendersByThreadAtom = Atom.family((threadId: ThreadId) =>
  environmentAtomList(`web:artifacts:${threadId}`, (environmentId) =>
    rendersAtom(environmentId, threadId),
  ),
);

/** Published pages, newest first, optionally scoped to a thread. */
export function useArtifacts(environmentIds: ReadonlyArray<EnvironmentId>, threadId?: ThreadId) {
  const selectRenders =
    threadId === undefined ? rendersByEnvironmentAtom : rendersByThreadAtom(threadId);
  const results = useAtomValue(selectRenders(environmentIdsKey(environmentIds)));
  const artifacts: Array<Artifact> = [];
  const failedEnvironmentIds: Array<EnvironmentId> = [];
  const loadingEnvironmentIds: Array<EnvironmentId> = [];
  const truncatedEnvironmentIds: Array<EnvironmentId> = [];
  for (const [index, result] of results.entries()) {
    const environmentId = environmentIds[index]!;
    if (result.waiting || result._tag === "Initial") loadingEnvironmentIds.push(environmentId);
    if (result._tag === "Failure") failedEnvironmentIds.push(environmentId);
    const list = AsyncResult.getOrElse(result, () => null);
    if (list === null) continue;
    if (list.truncated) truncatedEnvironmentIds.push(environmentId);
    for (const render of list.renders) artifacts.push({ ...render, environmentId });
  }
  artifacts.sort(
    (left, right) =>
      right.publishedAt.localeCompare(left.publishedAt) ||
      artifactKey(left).localeCompare(artifactKey(right)),
  );
  return {
    artifacts,
    failedEnvironmentIds,
    loadingEnvironmentIds,
    truncatedEnvironmentIds,
    isLoading: loadingEnvironmentIds.length > 0,
    truncated: truncatedEnvironmentIds.length > 0,
    refresh: () => {
      for (const environmentId of environmentIds)
        appAtomRegistry.refresh(rendersAtom(environmentId, threadId));
    },
  };
}
