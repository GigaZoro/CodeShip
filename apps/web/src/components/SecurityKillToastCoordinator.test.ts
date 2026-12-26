import type { ServerCrashIncident } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  incidents: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyArray<ServerCrashIncident>
  >,
  addToast: vi.fn<(toast: { readonly title?: unknown; readonly description?: unknown }) => void>(),
}));

vi.mock(import("../state/server"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  mocks.incidents = Atom.make<ReadonlyArray<ServerCrashIncident>>([]);
  return {
    environmentServerConfigsAtom: Atom.make(
      () =>
        new Map([
          [
            "environment-1",
            { environment: { label: "Work Mac", capabilities: { crashSummary: true } } },
          ],
        ]),
    ),
    serverEnvironment: {
      crashSummaryOnConnect: () =>
        Atom.make((get) => AsyncResult.success({ incidents: get(mocks.incidents) })),
    },
  } as never;
});
vi.mock(import("../state/presentation"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentSummaries: { identitiesAtom: Atom.make([]) } } as never;
});
vi.mock(import("./ui/toast"), () => ({ toastManager: { add: mocks.addToast } }) as never);

import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { startSecurityKillToasts } from "./SecurityKillToastCoordinator";

const killedStart = (at: string): ServerCrashIncident => ({
  at,
  type: "server_start",
  reason: "crash",
  securityKill: { agent: "sentineld_helper", at },
});

const report = (incidents: ReadonlyArray<ServerCrashIncident>) => {
  const stop = startSecurityKillToasts();
  try {
    appAtomRegistry.set(mocks.incidents, incidents);
  } finally {
    stop();
  }
};

describe("startSecurityKillToasts", () => {
  beforeEach(() => {
    removeLocalStorageItem("t3code:security-kills-notified:v1");
    mocks.addToast.mockClear();
    appAtomRegistry.set(mocks.incidents, []);
  });

  it("tells once which agent stopped the server, also after a reload", () => {
    const incidents = [killedStart("2026-12-26T17:26:19.275Z")];
    report(incidents);
    report(incidents);

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    const [toast] = mocks.addToast.mock.calls[0]!;
    expect(toast.title).toBe("Security software stopped T3.CodeShip on Work Mac");
    expect(toast.description).toMatch(/^sentineld_helper force-stopped it at .*2026/);
  });

  it("tells again of the next kill", () => {
    report([killedStart("2026-12-25T09:23:52.000Z")]);
    report([killedStart("2026-12-26T17:26:19.275Z"), killedStart("2026-12-25T09:23:52.000Z")]);

    expect(mocks.addToast).toHaveBeenCalledTimes(2);
  });

  it("says nothing of a plain crash, or of a kill before the last start", () => {
    report([
      { at: "2026-12-27T08:00:00.000Z", type: "server_start", reason: "crash" },
      killedStart("2026-12-26T17:26:19.275Z"),
    ]);

    expect(mocks.addToast).not.toHaveBeenCalled();
  });
});
