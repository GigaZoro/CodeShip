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

import { retryClerkLoad } from "../components/clerk/clerkLoadFailure";
import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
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
const CLERK_RETRY_DELAY_MS = 5_000;

// A failed Clerk script stays cached until the page reloads. The retry budget must survive
// that reload, including when multiple saved machines need the same sign-in.
function claimClerkRetry(): boolean {
  try {
    const storage = window.sessionStorage;
    if (storage.getItem(CLERK_RETRY_KEY) !== null) return false;
    storage.setItem(CLERK_RETRY_KEY, "1");
    return storage.getItem(CLERK_RETRY_KEY) === "1";
  } catch (error) {
    console.error("Cannot guard an automatic T3 Connect reload", error);
    return false;
  }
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
          window.sessionStorage.removeItem(CLERK_RETRY_KEY);
        } catch (error) {
          console.error("Cannot clear the T3 Connect reload guard", error);
        }
      }
      return;
    }
    if (!startup.current) return;

    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    // A drop or an edit via an assistive device need not count as browser user activation.
    const stop = () => {
      startup.current = false;
      listeners.abort();
    };
    window.addEventListener("input", stop, options);
    window.addEventListener("drop", stop, options);
    window.addEventListener("paste", stop, options);

    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined || !navigator.onLine) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (
          startup.current &&
          clerk.status === "error" &&
          navigator.onLine &&
          navigator.userActivation?.hasBeenActive === false &&
          claimClerkRetry()
        ) {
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
