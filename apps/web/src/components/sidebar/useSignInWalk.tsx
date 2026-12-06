import type { DetectedManualStepEntry } from "@t3tools/client-runtime/state/manualSteps";
import { lazy, Suspense, useState, type ReactNode } from "react";

// The guided sign-in carries the provider and MCP sign-in flows, which most visits never open.
const SignInAllDialog = lazy(() => import("../manualSteps/SignInAllDialog"));

/**
 * Owns the guided sign-in walk for the sidebar. The walk's own refreshes remove the blockers it
 * started from, and with them the Needs you group and box, so it has to live above both: call this
 * in the sidebar, render `dialog` there and hand `start` down. Closing clears the walk, so a
 * blocker that appears later never reopens a finished one.
 */
export function useSignInWalk(): {
  readonly start: (entries: ReadonlyArray<DetectedManualStepEntry>) => void;
  readonly dialog: ReactNode;
} {
  const [entries, setEntries] = useState<ReadonlyArray<DetectedManualStepEntry> | null>(null);
  const dialog =
    entries === null ? null : (
      <Suspense fallback={null}>
        <SignInAllDialog entries={entries} onClose={() => setEntries(null)} />
      </Suspense>
    );
  return { start: setEntries, dialog };
}
