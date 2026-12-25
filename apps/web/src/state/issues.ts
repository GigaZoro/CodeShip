import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { workstreamIssueTargets } from "@t3tools/client-runtime/chat-workstreams";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueRef, IssueState, ThreadIssueLink } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useServerConfigs } from "./entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";

export type { IssueListTarget };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

/** Null until the tracker answers, and always for a server that has no summary read. */
export function useLinkedIssueSummary(
  environmentId: EnvironmentId,
  link: ThreadIssueLink,
  mountScope: "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const configs = useServerConfigs();
  return useEnvironmentQuery(
    configs.get(environmentId)?.environment.capabilities.issueSummaries === true
      ? issueEnvironment.summary({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

/** Reuse the badge's cached summary. A missing or unreadable link must never hide a chat. */
export function useWorkstreamLabels(threads: readonly EnvironmentThreadShell[]) {
  const configs = useServerConfigs();
  const { targets, limited } = workstreamIssueTargets(
    threads.filter(
      (thread) =>
        configs.get(thread.environmentId)?.environment.capabilities.issueSummaries === true,
    ),
  );
  const labels = useAtomValue(issueEnvironment.workstreamLabels(targets));
  return { labels, limited };
}

/** Kept by content: a sidebar row renders far more often than its links change. */
const sidebarIssueState = Atom.family((key: string) => {
  const { environmentId, inputs } = JSON.parse(key) as {
    readonly environmentId: EnvironmentId;
    readonly inputs: ReadonlyArray<IssueRef>;
  };
  return Atom.make((get): IssueState | null => {
    const states = inputs.map(
      (input) =>
        selectEnvironmentQueryData(
          get(issueEnvironment.summary({ environmentId, input }, "sidebar")),
        )?.state,
    );
    const open = states.find((state) => state?.category === "open");
    if (open !== undefined) return open;
    if (states.includes(undefined)) return null;
    return (
      states.find((state) => state?.closeReason && state.closeReason !== "completed") ??
      states[0] ??
      null
    );
  }).pipe(Atom.withLabel(`issues:sidebar-state:${key}`));
});

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const configs = useServerConfigs();
  return useAtomValue(
    links?.length && configs.get(environmentId)?.environment.capabilities.issueSummaries === true
      ? sidebarIssueState(JSON.stringify({ environmentId, inputs: links.map(linkedIssueRef) }))
      : emptySidebarIssueState,
  );
}

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, formatEnvironmentQueryError);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const view = useAtomValue(mergedIssueLists.atom(targets));
  return {
    ...view,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
    reload: () => mergedIssueLists.refresh(appAtomRegistry, targets, "background"),
    retry: () => mergedIssueLists.retry(appAtomRegistry, targets),
  };
}

/** After a write made beside the list, such as a state change in the detail panel. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(
  issueEnvironment.candidates,
  formatEnvironmentQueryError,
);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(mergedIssueCandidates.atom(targets));
}
