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

const NOTIFIED_STORAGE_KEY = "t3code:database-growth-notified:v1";
/** When the last episode this browser told of started, by environment. */
const NotifiedEpisodes = Schema.Record(Schema.String, Schema.Number);

/** True for the first notice of each episode in this browser, unless its storage forgets. */
const claimNotice = (environmentId: EnvironmentId, startedAt: number) => {
  const notified = readLocalStorageValue(NOTIFIED_STORAGE_KEY, {}, NotifiedEpisodes);
  if (notified[environmentId] === startedAt) return false;
  writeLocalStorageValue(
    NOTIFIED_STORAGE_KEY,
    { ...notified, [environmentId]: startedAt },
    {},
    NotifiedEpisodes,
  );
  return true;
};

/** Says once per episode that a machine's database could soon fill its disk. */
export function startDatabaseGrowthToasts(router: AnyRouter): () => void {
  // Storage can be full or blocked; the notice must still come, and come once in this run.
  const seen = new Map<EnvironmentId, { readonly startedAt: number; readonly close: () => void }>();
  return appAtomRegistry.subscribe(
    databaseStatusesAtom,
    (statuses) => {
      // A disconnected machine has no entry here, so its notice stays.
      for (const { environmentId, status } of statuses) {
        const startedAt = status.growthWarning?.startedAt;
        const last = seen.get(environmentId);
        if (last?.startedAt === startedAt) continue;
        last?.close();
        seen.delete(environmentId);
        if (startedAt === undefined) continue;
        if (!claimNotice(environmentId, startedAt)) {
          seen.set(environmentId, { startedAt, close: () => {} });
          continue;
        }
        const host =
          appAtomRegistry
            .get(environmentSummaries.identitiesAtom)
            .find((identity) => identity.environmentId === environmentId)?.label ?? environmentId;
        const id = toastManager.add({
          type: "warning",
          title: t("{host} could run out of disk space", { host }),
          description: describeDatabaseWarning(status),
          // Nobody may be looking when it comes, and it comes once.
          timeout: 0,
          actionProps: {
            children: t("Open storage settings"),
            onClick: () => {
              toastManager.close(id);
              void router.navigate({ to: "/settings/maintenance", hash: "storage-database" });
            },
          },
          data: { source: "database-growth" },
        });
        seen.set(environmentId, { startedAt, close: () => toastManager.close(id) });
      }
    },
    { immediate: true },
  );
}
