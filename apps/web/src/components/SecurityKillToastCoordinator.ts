import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { t } from "~/i18n";

import { getClientSettings } from "../hooks/useSettings";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { formatDateTimeTimestamp } from "../timestampFormat";
import { toastManager } from "./ui/toast";

const NOTIFIED_STORAGE_KEY = "t3code:security-kills-notified:v1";
/** When the last kill this browser told of happened, by environment. */
const NotifiedKills = Schema.Record(Schema.String, Schema.String);
/** Enough to reach the last start past what the server recorded since. */
const INCIDENT_LIMIT = 20;

/** The servers whose last start followed a kill by a security agent, read again on each connect. */
const securityKillsAtom = Atom.make((get) =>
  [...get(environmentServerConfigsAtom)].flatMap(([environmentId, { environment }]) => {
    if (environment.capabilities.crashSummary !== true) return [];
    const summary = Option.getOrUndefined(
      AsyncResult.value(
        get(
          serverEnvironment.crashSummaryOnConnect({
            environmentId,
            input: { limit: INCIDENT_LIMIT },
          }),
        ),
      ),
    );
    const kill = summary?.incidents.find(({ type }) => type === "server_start")?.securityKill;
    if (kill === undefined) return [];
    const host = get(environmentSummaries.identitiesAtom).find(
      (identity) => identity.environmentId === environmentId,
    )?.label;
    return [{ environmentId, host: host ?? environment.label, kill }];
  }),
);

const notifiedKills = () => getLocalStorageItem(NOTIFIED_STORAGE_KEY, NotifiedKills) ?? {};

/** True once for each kill in this browser, also after a reload. */
const claimNotice = (environmentId: EnvironmentId, at: string) => {
  const notified = notifiedKills();
  if (notified[environmentId] === at) return false;
  setLocalStorageItem(NOTIFIED_STORAGE_KEY, { ...notified, [environmentId]: at }, NotifiedKills);
  return true;
};

/** Says once why T3.CodeShip disappeared when security software on its computer killed it. */
export function startSecurityKillToasts(): () => void {
  return appAtomRegistry.subscribe(
    securityKillsAtom,
    (kills) => {
      for (const { environmentId, host, kill } of kills) {
        if (!claimNotice(environmentId, kill.at)) continue;
        toastManager.add({
          type: "warning",
          title: t("Security software stopped T3.CodeShip on {host}", { host }),
          description: t(
            "{agent} force-stopped it at {time}. Commands that were running may be unfinished. Ask whoever manages this computer why.",
            {
              agent: kill.agent,
              time: formatDateTimeTimestamp(kill.at, getClientSettings().timestampFormat),
            },
          ),
          // It explains something that happened while nobody may have been looking.
          timeout: 0,
          data: { source: "security-kill" },
        });
      }
    },
    { immediate: true },
  );
}
