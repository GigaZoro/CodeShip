import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  settledShelfListPredicate,
  hasMoreOlderSettledPages,
  olderSettledFolderNames,
  planFilteredOlderSettledPress,
  settledShelfFrontier,
  NO_OLDER_SETTLED_SHELF_REQUESTS,
  prepareOlderSettledShelf,
  setOlderSettledShelfRequest,
  type OlderSettledShelfRequestState,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettledScope,
  type OlderSettledShelfEnvironment,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { olderSettledThreads, threadFamilies } from "./threads";

const NO_SHELF: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> = new Map();

interface OlderSettledShelfInput {
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  /** A collapsed shelf mounts no pages, so a reconnect reads none; expanding restores them. */
  readonly expanded: boolean;
  /** Rows the shelf shows; pages are read until it lists that many. */
  readonly visibleCount: number;
  /** A status or tag filter picks the rows, so only a press requests a page. */
  readonly filtered: boolean;
}

type OlderSettledShelf = ReturnType<typeof useOlderSettledShelf>;

/** One shelf owns paging for all settled chats, optionally scoped to a selected folder. */
export function useOlderSettledShelf(
  input: OlderSettledShelfInput,
  requestState?: OlderSettledShelfRequestState,
) {
  const [localRequests, setLocalRequests] = useState(NO_OLDER_SETTLED_SHELF_REQUESTS);
  const requested = requestState
    ? (requestState.requested ?? NO_OLDER_SETTLED_SHELF_REQUESTS)
    : localRequests;
  const setRequested = requestState?.setRequested ?? setLocalRequests;
  const { scopes, scopeKey, pages, shelfScopes } = prepareOlderSettledShelf(
    { ...input, id: "" },
    requested,
  );
  const loaded = shelfScopes.filter(({ pages }) => pages > 0);
  const loadedKey = JSON.stringify(loaded);
  const shelf = useAtomValue(olderSettledThreads.shelvesAtom([shelfScopes]))[0] ?? NO_SHELF;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the requested older settled pages into the thread family registry while shown
  useEffect(() => {
    const loaded = JSON.parse(loadedKey) as ReadonlyArray<{
      readonly scope: OlderSettledScope;
      readonly pages: number;
    }>;
    const releases = loaded.map(({ scope, pages }) =>
      threadFamilies.mountRows(
        appAtomRegistry,
        scope.environmentId,
        olderSettledThreads.rowsKey(scope, pages),
        olderSettledThreads.pageRowsAtom(scope, pages),
      ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [loadedKey]);

  const olderOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.older ?? null;
  const pagesOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.pages;
  const frontier = settledShelfFrontier([...shelf.values()]);
  const grow = (next: ReadonlyMap<EnvironmentId, number>) =>
    setRequested((current) =>
      setOlderSettledShelfRequest(current, new Set([""]), "", { scopeKey, pages: next }),
    );
  return {
    environments: shelf,
    visibleCount: input.expanded ? input.visibleCount : 0,
    filtered: input.filtered,
    pages,
    grow,
    showMoreFiltered: (shownCount: number, listedCount: number) => {
      const next = planFilteredOlderSettledPress({
        requested: pages,
        environments: shelf,
        shownCount,
        listedCount,
      });
      if (next.pages !== pages) grow(next.pages);
      return next.visibleCount;
    },
    hasMorePages: [...shelf.values()].some(({ pages }) => hasMoreOlderSettledPages(pages)),
    isListed: settledShelfListPredicate(frontier),
    /** Older settled threads in scope that are not local; add it to the local rows. */
    unloadedCount: [...shelf.values()].reduce((total, { unloaded }) => total + unloaded, 0),
    /** Folders that hold older settled threads in scope, for the folder list. */
    folderNames: olderSettledFolderNames({ olderSettled: olderOf, scopes }),
    loading: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "pending"),
    failed: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "failed"),
    retry: () => {
      for (const { scope, pages } of loaded) {
        if (pagesOf(scope.environmentId)?.status === "failed")
          olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
      }
    },
  };
}

/** Reads the next pages while a shelf lists fewer rows than it shows. */
export function useOlderSettledShelfGrowth(
  shelves: ReadonlyArray<{ readonly shelf: OlderSettledShelf; readonly listedCount: number }>,
) {
  const growing = shelves.flatMap(({ shelf, listedCount }) => {
    if (shelf.filtered) return [];
    const wanted = wantedOlderSettledPages({
      requested: shelf.pages,
      environments: shelf.environments,
      listedCount,
      visibleCount: shelf.visibleCount,
    });
    return wanted === shelf.pages ? [] : [{ grow: shelf.grow, wanted }];
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more older settled pages when the listed threads cannot fill the visible count
  useEffect(() => {
    for (const { grow, wanted } of growing) grow(wanted);
  }, [growing]);
}

/**
 * Threads of these projects that this client does not hold (older settled threads), for counts
 * shown outside the shelf, such as a removal confirm.
 */
export function readUnloadedThreadCount(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): number {
  return unloadedOlderSettledCount({
    olderSettled: (environmentId) =>
      appAtomRegistry.get(olderSettledThreads.olderSettledAtom(environmentId)),
    scopes: [...new Set(members.map((member) => member.environmentId))].map((environmentId) => ({
      environmentId,
      projectIds: members.flatMap((member) =>
        member.environmentId === environmentId ? [member.id] : [],
      ),
    })),
    threads: threads.filter((thread) =>
      members.some(
        (member) => member.environmentId === thread.environmentId && member.id === thread.projectId,
      ),
    ),
  });
}
