import { addLinkedMachineRoute } from "@t3tools/client-runtime/link-request";
import { linkThroughRoutes } from "@t3tools/client-runtime/state/peerLinks";
import { AuthAccessWriteScope, EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { XIcon } from "lucide-react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { usePeerLinkLists } from "~/hooks/usePeerLinkLists";
import { t } from "~/i18n";
import { useRelayEnvironmentDiscovery } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { AddLinkedMachineAction } from "../settings/AddLinkedMachineAction";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";
import { Button } from "../ui/button";

const dismissedMachines = Schema.Array(EnvironmentId);

export function LinkedMachineSuggestions({
  machines,
  onLeave,
}: {
  readonly machines: readonly SidebarMachine[];
  readonly onLeave?: (() => void) | undefined;
}) {
  const { hosts, lists } = usePeerLinkLists();
  const writable = useEnvironmentsWithScope(hosts, AuthAccessWriteScope);
  const { environments: connect } = useRelayEnvironmentDiscovery();
  const now = DateTime.makeUnsafe(useNowMinute());
  const [dismissed, setDismissed] = useLocalStorage(
    "t3code:sidebar:dismissed-linked-machines",
    [],
    dismissedMachines,
  );
  const savedEnvironmentIds = new Set(machines.map((machine) => machine.environmentId));
  const routes = linkThroughRoutes({
    sourceEnvironmentId: null,
    now,
    hosts: hosts.flatMap(({ environmentId }, index) => {
      const list = lists[index];
      return writable.has(environmentId) && list?._tag === "Success"
        ? [{ environmentId, links: list.value.links }]
        : [];
    }),
  });
  const missing = new Map<EnvironmentId, { host: (typeof hosts)[number]; link: PeerLinkSummary }>();
  for (const [index, host] of hosts.entries()) {
    const list = lists[index];
    if (list?._tag !== "Success") continue;
    for (const link of list.value.links) {
      if (savedEnvironmentIds.has(link.environmentId) || dismissed.includes(link.environmentId))
        continue;
      // Several hosts can name the same machine. Prefer one that can pair this client.
      if (
        !missing.has(link.environmentId) ||
        routes.get(link.environmentId)?.viaEnvironmentId === host.environmentId
      ) {
        missing.set(link.environmentId, { host, link });
      }
    }
  }
  const status = lists.some((list) => list._tag === "Failure")
    ? t("Could not load linked environments")
    : lists.some((list) => list._tag === "Initial")
      ? t("Loading linked environments…")
      : null;
  return (
    <>
      {status !== null && (
        <li className="flex min-h-10 items-center py-2 text-xs text-muted-foreground last:pb-0">
          <span role="status">{status}</span>
        </li>
      )}
      {[...missing.values()].map(({ host, link }) => {
        const route = addLinkedMachineRoute({ savedEnvironmentIds, connect, link });
        if (route.kind === "in-app") return null;
        return (
          <li key={link.environmentId} className="flex items-center gap-2 py-2 last:pb-0">
            <div className="min-w-0 flex-1 text-xs">
              <p className="truncate font-medium">{link.label}</p>
              <p className="truncate text-muted-foreground">
                {t("Linked via {name}", { name: host.label })}
              </p>
            </div>
            <AddLinkedMachineAction
              viaEnvironmentId={host.environmentId}
              link={link}
              route={route}
              onLeave={onLeave}
            />
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("Dismiss {name} on this device", { name: link.label })}
              onClick={() => setDismissed((ids) => [...ids, link.environmentId])}
            >
              <XIcon aria-hidden />
            </Button>
          </li>
        );
      })}
    </>
  );
}
