import { addLinkedMachineRoute } from "@t3tools/client-runtime/link-request";
import { pairsThroughLink } from "@t3tools/client-runtime/state/peerLinks";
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

export function LinkedMachineSuggestions({ machines }: { machines: readonly SidebarMachine[] }) {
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
        (writable.has(host.environmentId) && pairsThroughLink(link, now))
      ) {
        missing.set(link.environmentId, { host, link });
      }
    }
  }
  return [...missing.values()].map(({ host, link }) => {
    const route = addLinkedMachineRoute({ savedEnvironmentIds, connect, link });
    if (route.kind === "in-app") return null;
    return (
      <li key={link.environmentId} className="flex items-center gap-2 py-2">
        <div className="min-w-0 flex-1 text-xs">
          <p className="truncate font-medium">{link.label}</p>
          <p className="truncate text-muted-foreground">
            {t("Linked via {name}", { name: host.label })}
          </p>
        </div>
        <AddLinkedMachineAction viaEnvironmentId={host.environmentId} link={link} route={route} />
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
  });
}
