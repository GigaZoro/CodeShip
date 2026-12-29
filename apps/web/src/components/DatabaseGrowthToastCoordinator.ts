import { describeDatabaseWarning } from "@t3tools/client-runtime/host-resources";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { t } from "~/i18n";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { databaseStatusesAtom } from "../state/databaseStorage";
import { environmentSummaries } from "../state/presentation";
import { toastManager } from "./ui/toast";

/** Holds when the last episode this browser told of started; a key each, so claims never overwrite. */
const notifiedStorageKey = (environmentId: EnvironmentId) =>
  `t3code:database-growth-notified:v1:${environmentId}`;

interface Episode {
  readonly startedAt: number;
  /** Names the notice and its lock; machines can share a label. */
  readonly noticeId: string;
  readonly ended: AbortController;
  description: string | null;
}

/**
 * True in one tab at a time, until `signal` aborts: tabs that see an episode at once cannot see yet
 * what the other stored. Also true where the browser has no locks, such as over plain HTTP: two
 * notices beat none.
 */
const claimInThisTab = (name: string, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    const locks = navigator.locks as LockManager | undefined;
    if (locks === undefined) {
      resolve(true);
      return;
    }
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        if (lock === null || signal.aborted) return;
        return new Promise<void>((release) => {
          signal.addEventListener("abort", () => release(), { once: true });
        });
      })
      .catch(() => resolve(true));
  });

/** Says once per episode that a machine's database could soon fill its disk. */
export function startDatabaseGrowthToasts(router: AnyRouter): () => void {
  const episodes = new Map<EnvironmentId, Episode>();

  const tell = async (environmentId: EnvironmentId, episode: Episode) => {
    const { startedAt, noticeId, ended } = episode;
    if (!(await claimInThisTab(noticeId, ended.signal)) || ended.signal.aborted) return;
    const storageKey = notifiedStorageKey(environmentId);
    if (readLocalStorageValue(storageKey, 0, Schema.Number) === startedAt) return;
    // Storage can be full or blocked; the notice must still come.
    writeLocalStorageValue(storageKey, startedAt, 0, Schema.Number);
    const host =
      appAtomRegistry
        .get(environmentSummaries.identitiesAtom)
        .find((identity) => identity.environmentId === environmentId)?.label ?? environmentId;
    toastManager.add({
      id: noticeId,
      type: "warning",
      title: t("{host} could run out of disk space", { host }),
      description: episode.description,
      // Nobody may be looking when it comes, and it comes once.
      timeout: 0,
      actionProps: {
        children: t("Open storage settings"),
        onClick: () => {
          toastManager.close(noticeId);
          void router.navigate({ to: "/settings/maintenance", hash: "storage-database" });
        },
      },
      data: { source: "database-growth" },
    });
  };

  const end = (environmentId: EnvironmentId, { ended, noticeId }: Episode) => {
    episodes.delete(environmentId);
    ended.abort();
    toastManager.close(noticeId);
  };

  const unsubscribe = appAtomRegistry.subscribe(
    databaseStatusesAtom,
    (statuses) => {
      // A disconnected machine has no entry here, so its notice stays.
      for (const { environmentId, status } of statuses) {
        const startedAt = status.growthWarning?.startedAt;
        const description = describeDatabaseWarning(status);
        const current = episodes.get(environmentId);
        if (current !== undefined && current.startedAt === startedAt) {
          if (current.description === description) continue;
          current.description = description;
          // Leaves a notice the user dismissed closed.
          toastManager.update(current.noticeId, { description });
          continue;
        }
        if (current !== undefined) end(environmentId, current);
        if (startedAt === undefined) continue;
        const episode: Episode = {
          startedAt,
          noticeId: `database-growth:${environmentId}:${startedAt}`,
          ended: new AbortController(),
          description,
        };
        episodes.set(environmentId, episode);
        void tell(environmentId, episode);
      }
    },
    { immediate: true },
  );
  return () => {
    unsubscribe();
    for (const [environmentId, episode] of episodes) end(environmentId, episode);
  };
}
