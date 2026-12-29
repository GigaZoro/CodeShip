import { useClerk } from "@clerk/react";
import {
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
  setManagedRelaySessionRecovery,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, useRef, type ReactNode } from "react";

import { useBrowserSurfaceStore } from "../browser/browserSurfaceStore";
import { retryClerkLoad } from "../components/clerk/clerkLoadFailure";
import { environmentCatalog } from "../connection/catalog";
import { isGuestPage } from "../guestPage";
import { useAttachmentUploadStore } from "../lib/attachmentUploadState";
import { claimSessionReload, startupReloadState } from "../lib/reloadGuard";
import { runtime } from "../lib/runtime";
import { readActivePreviewSessions } from "../previewStateStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
  });
}

type ClerkInstance = ReturnType<typeof useClerk>;

const CLERK_RETRY_KEY = "t3code:clerk-load-retried";
const LAST_CLERK_RETRY_KEY = "t3code:last-clerk-load-error-retry-at";
const CLERK_RETRY_DELAY_MS = 5_000;

// A hosted tab or recording can start without a gesture in the main document.
// Read live state at the deadline, including after a long offline interval.
function canReloadForClerk(): boolean {
  return (
    navigator.userActivation?.hasBeenActive === false &&
    !startupReloadState.credentialCaptured &&
    !isGuestPage() &&
    window.location.pathname !== "/pair" &&
    !document.activeElement?.matches("iframe, webview") &&
    Object.keys(readActivePreviewSessions()).length === 0 &&
    Object.keys(useBrowserSurfaceStore.getState().activityByTabId).length === 0 &&
    !Object.values(useAttachmentUploadStore.getState().uploadsByImageId).some(
      (upload) => upload.status === "uploading",
    )
  );
}

function useClerkStartupRetry(clerk: ClerkInstance) {
  const startup = useRef(true);
  const status = clerk.status;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coordinate a failed provider boot with browser connectivity and user activity
  useEffect(() => {
    if (status === "ready" || status === "degraded") {
      startup.current = false;
      if (status === "ready") {
        try {
          if (window.sessionStorage.getItem(CLERK_RETRY_KEY) !== null) {
            window.sessionStorage.removeItem(CLERK_RETRY_KEY);
          }
        } catch {
          // A blocked or uncleared guard leaves recovery to the manual action.
        }
      }
      return;
    }
    if (!startup.current) return;

    const listeners = new AbortController();
    const options = { capture: true, passive: true, signal: listeners.signal };
    // Reading, editing with assistive devices and dropping files need not activate the page.
    const stop = () => {
      startup.current = false;
      listeners.abort();
    };
    for (const event of [
      "input",
      "drop",
      "paste",
      "wheel",
      "touchstart",
      "pointerdown",
      "keydown",
    ]) {
      window.addEventListener(event, stop, options);
    }
    // Listen to viewport scrolling without mistaking automatic thread positioning for a gesture.
    window.addEventListener("scroll", stop, { passive: true, signal: listeners.signal });

    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined || !navigator.onLine) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (
          startup.current &&
          clerk.status === "error" &&
          navigator.onLine &&
          canReloadForClerk() &&
          claimSessionReload(CLERK_RETRY_KEY, "1")
        ) {
          try {
            window.sessionStorage.setItem(LAST_CLERK_RETRY_KEY, new Date().toISOString());
          } catch (error) {
            console.warn("Cannot record the last T3 Connect startup retry", error);
          }
          retryClerkLoad();
        }
      }, CLERK_RETRY_DELAY_MS);
    };
    if (status === "error") {
      window.addEventListener("online", schedule, options);
      schedule();
    }
    return () => {
      listeners.abort();
      window.clearTimeout(timer);
    };
  }, [clerk, status]);
}

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(): Promise<void> {
  const [removal, tokenReset] = await Promise.all([
    runAtomCommand(appAtomRegistry, environmentCatalog.removeRelayEnvironments, undefined, {
      reportFailure: false,
      reportDefect: false,
    }),
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
  ]);
  reportAtomCommandResult(tokenReset, { label: "cloud account cleanup" });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const managedRelayAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, clerkTokenReader(source)),
});

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // ClerkProvider creates the Clerk instance and owns its lifetime, so the
  // account service observes it for as long as this provider is mounted.
  const clerk = useClerk();
  useClerkStartupRetry(clerk);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the Clerk instance to the managed relay account service for the provider's lifetime
  useEffect(() => {
    const detach = managedRelayAccountService.attach(clerk);
    setManagedRelaySessionRecovery(appAtomRegistry, managedRelayAccountService.resync);
    return () => {
      setManagedRelaySessionRecovery(appAtomRegistry, null);
      detach();
    };
  }, [clerk]);
  return children;
}
