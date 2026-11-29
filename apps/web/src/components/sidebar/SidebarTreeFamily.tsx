import { useAtomValue } from "@effect/atom-react";
import { createOmittedSidebarChildrenAtom } from "@t3tools/client-runtime/state/thread-relationships";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentShell } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { threadFamilies } from "../../state/threads";

const omittedChildren = createOmittedSidebarChildrenAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateValueAtom: environmentShell.stateValueAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});

export function useSidebarOmittedChildren() {
  return useAtomValue(omittedChildren);
}

export function SidebarTreeFamily(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the family's missing shell rows while the sidebar displays or filters its children
  useEffect(
    () => threadFamilies.mount(appAtomRegistry, environmentId, threadId),
    [environmentId, threadId],
  );
  return null;
}
