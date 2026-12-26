import { previewBridge } from "~/components/preview/previewBridge";

import { browserDefaultTabState, resolveBrowserDefaults } from "./browserDefaults";
import { stopBrowserRecording } from "./browserRecording";

interface DesktopTabLease {
  references: number;
  closeTimer: number | null;
  /** Null once creating the tab failed, so the next wait for it tries again. */
  created: Promise<void> | null;
}

const leases = new Map<string, DesktopTabLease>();
const pendingTabOperations = new Map<string, Promise<void>>();

const enqueueDesktopTabOperation = (
  tabId: string,
  operation: () => Promise<void> | void,
): Promise<void> => {
  const previous = pendingTabOperations.get(tabId);
  const pending = previous
    ? previous.catch(() => undefined).then(operation)
    : Promise.resolve(operation());
  pendingTabOperations.set(tabId, pending);
  void pending
    .finally(() => {
      if (pendingTabOperations.get(tabId) === pending) {
        pendingTabOperations.delete(tabId);
      }
    })
    .catch(() => undefined);
  return pending;
};

/** Runs after tab creation and earlier calls. */
export function withDesktopTab(tabId: string, operation: () => Promise<void>): void {
  void enqueueDesktopTabOperation(tabId, operation).catch(() => undefined);
}

export interface AcquiredDesktopTab {
  /** Resolves once the desktop has the tab, which it asks for again after a failure. */
  readonly ready: () => Promise<void>;
  readonly release: () => void;
}

export function acquireDesktopTab(
  tabId: string,
  serverTab?: { readonly threadId: string; readonly tabId: string },
  agentOpened = false,
): AcquiredDesktopTab {
  const current: DesktopTabLease = leases.get(tabId) ?? {
    references: 0,
    closeTimer: null,
    created: null,
  };
  const create = () => {
    // Include defaults at creation to avoid painting a frame at 100%/system.
    const created = enqueueDesktopTabOperation(tabId, async () =>
      previewBridge?.createTab(tabId, {
        ...browserDefaultTabState(await resolveBrowserDefaults()),
        ...(serverTab === undefined ? {} : { serverTab }),
        ...(agentOpened ? { agentOpened } : {}),
      }),
    );
    void created.catch(() => {
      if (current.created === created) current.created = null;
    });
    return created;
  };
  const ready = () => (current.created ??= create());
  void ready();
  if (current.closeTimer !== null) window.clearTimeout(current.closeTimer);
  current.references += 1;
  current.closeTimer = null;
  leases.set(tabId, current);

  return {
    ready,
    release: () => {
      const lease = leases.get(tabId);
      if (!lease) return;
      lease.references = Math.max(0, lease.references - 1);
      if (lease.references > 0) return;
      lease.closeTimer = window.setTimeout(() => {
        const latest = leases.get(tabId);
        if (!latest || latest.references > 0) return;
        leases.delete(tabId);
        void enqueueDesktopTabOperation(tabId, async () => {
          await stopBrowserRecording(tabId).catch(() => null);
          await previewBridge?.closeTab(tabId);
        }).catch(() => undefined);
      }, 0);
    },
  };
}
