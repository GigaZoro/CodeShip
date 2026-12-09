import { useAtomValue } from "@effect/atom-react";
import { t } from "~/i18n";
import type {
  AdvertisedEndpoint,
  DesktopBridge,
  DesktopServerExposureState,
  TailscaleUnavailableReason,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

const DESKTOP_NETWORK_ACCESS_STALE_TIME_MS = 30_000;

type DesktopNetworkAccessBridge = Pick<
  DesktopBridge,
  "getAdvertisedEndpoints" | "getServerExposureState"
>;

export interface DesktopNetworkAccessSnapshot {
  readonly advertisedEndpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly serverExposureState: DesktopServerExposureState;
}

class DesktopNetworkAccessUnavailableError extends Schema.TaggedError<DesktopNetworkAccessUnavailableError>()(
  "DesktopNetworkAccessUnavailableError",
  {},
) {
  override get message(): string {
    return t("Desktop network access is unavailable.");
  }
}

class DesktopServerExposureStateLoadError extends Schema.TaggedError<DesktopServerExposureStateLoadError>()(
  "DesktopServerExposureStateLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return t("Failed to load desktop server exposure state.");
  }
}

class DesktopAdvertisedEndpointsLoadError extends Schema.TaggedError<DesktopAdvertisedEndpointsLoadError>()(
  "DesktopAdvertisedEndpointsLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return t("Failed to load advertised desktop endpoints.");
  }
}

function getDesktopNetworkAccessBridge(): DesktopNetworkAccessBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopNetworkAccessStateAtom(
  getBridge: () => DesktopNetworkAccessBridge | undefined,
) {
  const loadDesktopNetworkAccess = Effect.fn("loadDesktopNetworkAccess")(function* () {
    const bridge = getBridge();
    if (!bridge) {
      return yield* new DesktopNetworkAccessUnavailableError();
    }
    const [serverExposureState, advertisedEndpoints] = yield* Effect.all(
      [
        Effect.tryPromise({
          try: () => bridge.getServerExposureState(),
          catch: (cause) => new DesktopServerExposureStateLoadError({ cause }),
        }),
        Effect.tryPromise({
          try: () => bridge.getAdvertisedEndpoints(),
          catch: (cause) => new DesktopAdvertisedEndpointsLoadError({ cause }),
        }),
      ],
      { concurrency: "unbounded" },
    );
    return {
      advertisedEndpoints,
      serverExposureState,
    } satisfies DesktopNetworkAccessSnapshot;
  });

  return Atom.make(loadDesktopNetworkAccess()).pipe(
    // Retain the snapshot, but let the SWR wrapper revalidate when Settings remounts.
    Atom.keepAlive,
    Atom.swr({
      staleTime: DESKTOP_NETWORK_ACCESS_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.withLabel("desktop:network-access"),
  );
}

export const desktopNetworkAccessStateAtom = createDesktopNetworkAccessStateAtom(
  getDesktopNetworkAccessBridge,
);

const LOCAL_TAILSCALE_REVALIDATE_INTERVAL_MS = 60_000;

const IDLE_LOCAL_TAILSCALE_ATOM = Atom.make<TailscaleUnavailableReason | null>(null).pipe(
  Atom.withLabel("desktop:local-tailscale-unavailable-reason:idle"),
);

let refreshMountedLocalTailscaleProbe: ((forceRefresh: boolean) => void) | null = null;

/**
 * Live primitive atom for desktop local Tailscale availability. Active only while subscribed by a
 * view with a Tailscale-blocked remote machine: forces a fresh probe on activation and window
 * focus/online wakeups, revalidates on the desktop cache TTL while mounted, and cleans up when the
 * last subscriber leaves. Primitive equality suppresses re-renders when the status is unchanged.
 */
export const localTailscaleUnavailableReasonAtom = Atom.make<TailscaleUnavailableReason | null>(
  (get) => {
    const probe =
      typeof window === "undefined"
        ? undefined
        : window.desktopBridge?.getTailscaleUnavailableReason;
    if (!probe) return null;

    let disposed = false;
    let inFlight: Promise<void> | null = null;
    let queuedForce = false;

    const run = (forceRefresh: boolean) => {
      if (disposed) return;
      if (inFlight !== null) {
        if (forceRefresh) queuedForce = true;
        return;
      }
      inFlight = probe(forceRefresh ? { forceRefresh: true } : undefined)
        .then((reason) => {
          if (!disposed) get.setSelf(reason);
        })
        .catch(() => {})
        .finally(() => {
          inFlight = null;
          if (queuedForce && !disposed) {
            queuedForce = false;
            run(true);
          }
        });
    };

    refreshMountedLocalTailscaleProbe = run;
    const handleWakeup = () => run(true);
    const timer = window.setInterval(() => run(false), LOCAL_TAILSCALE_REVALIDATE_INTERVAL_MS);
    window.addEventListener("focus", handleWakeup);
    window.addEventListener("online", handleWakeup);
    run(true);

    get.addFinalizer(() => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", handleWakeup);
      window.removeEventListener("online", handleWakeup);
      if (refreshMountedLocalTailscaleProbe === run) {
        refreshMountedLocalTailscaleProbe = null;
      }
    });

    return null;
  },
).pipe(Atom.withLabel("desktop:local-tailscale-unavailable-reason"));

/** Forces the active desktop local-Tailscale probe to recheck immediately (e.g. on Retry now). */
export function refreshLocalTailscaleStatus(options?: { readonly forceRefresh?: boolean }): void {
  refreshMountedLocalTailscaleProbe?.(options?.forceRefresh === true);
}

/**
 * Reads local desktop Tailscale availability only while `active` is true, so healthy or
 * non-Tailscale sessions do not probe Tailscale.
 */
export function useLocalTailscaleUnavailableReason(
  active: boolean,
): TailscaleUnavailableReason | null {
  return useAtomValue(active ? localTailscaleUnavailableReasonAtom : IDLE_LOCAL_TAILSCALE_ATOM);
}

export function refreshDesktopNetworkAccessState(): void {
  appAtomRegistry.refresh(desktopNetworkAccessStateAtom);
}
