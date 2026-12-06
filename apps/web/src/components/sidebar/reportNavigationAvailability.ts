import type { GoDestinationId } from "@t3tools/shared/navigationDestinations";

// A rejected report leaves the native menu stale for the whole session, so retry a few times.
const RETRY_DELAYS_MS: ReadonlyArray<number> = [1_000, 4_000, 15_000];

/**
 * Sends the hidden Go destinations to the desktop host, retrying a rejected report with a bounded
 * backoff. Returns a cancel function that stops pending retries once a newer report supersedes it.
 */
export function reportHiddenGoDestinations(
  report: (hidden: ReadonlyArray<GoDestinationId>) => Promise<void>,
  hidden: ReadonlyArray<GoDestinationId>,
): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const attempt = (retriesDone: number): void => {
    report(hidden).catch((error: unknown) => {
      console.error("Could not update the desktop Go menu.", error);
      const delay = RETRY_DELAYS_MS[retriesDone];
      if (cancelled || delay === undefined) return;
      timer = setTimeout(() => attempt(retriesDone + 1), delay);
    });
  };
  attempt(0);

  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
