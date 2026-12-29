import type { ServerCrashIncident } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  incidents: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyArray<ServerCrashIncident>
  >,
  addToast: vi.fn<(toast: { readonly title?: unknown; readonly description?: unknown }) => void>(),
  hasScope: vi.fn(() => true),
  readSummary: vi.fn(),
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
      crashSummaryOnConnect: () => {
        mocks.readSummary();
        return Atom.make((get) => AsyncResult.success({ incidents: get(mocks.incidents) }));
      },
    },
  } as never;
});
vi.mock(import("../state/presentation"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentSummaries: { identitiesAtom: Atom.make([]) } } as never;
});
vi.mock(import("../state/session"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSession: { sessionStateAtom: () => Atom.make(null) },
    sessionHasScope: mocks.hasScope,
  } as never;
});
vi.mock(import("./ui/toast"), () => ({ toastManager: { add: mocks.addToast } }) as never);

import * as Schema from "effect/Schema";

import { removeLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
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

const STORAGE_KEY = "t3code:security-kills-notified:v1";

describe("startSecurityKillToasts", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    removeLocalStorageItem(STORAGE_KEY);
    mocks.readSummary.mockClear();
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

  it("tells of the kill when the server restarted cleanly since", () => {
    report([
      { at: "2026-12-29T07:40:51.436Z", type: "server_start", reason: "manual" },
      killedStart("2026-12-29T07:40:48.463Z"),
    ]);

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
  });

  it("says nothing of a plain crash, or of a kill before the last crash", () => {
    report([
      { at: "2026-12-27T08:00:00.000Z", type: "server_start", reason: "crash" },
      killedStart("2026-12-26T17:26:19.275Z"),
    ]);

    expect(mocks.addToast).not.toHaveBeenCalled();
  });

  it("tells once in this run when the browser's storage is blocked", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const blocked = () => {
      throw new Error("storage is blocked");
    };
    vi.stubGlobal("window", {
      localStorage: { getItem: blocked, setItem: blocked },
      dispatchEvent: () => true,
    });
    const stop = startSecurityKillToasts();
    for (const agent of ["sentineld_helper", "sentineld"]) {
      const start = killedStart("2026-12-26T17:26:19.275Z");
      appAtomRegistry.set(mocks.incidents, [
        { ...start, securityKill: { ...start.securityKill!, agent } },
      ]);
    }
    stop();

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("tells of the kill when what it stored cannot be read", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    setLocalStorageItem(STORAGE_KEY, ["not", "a", "record"], Schema.Array(Schema.String));
    const incidents = [killedStart("2026-12-26T17:26:19.275Z")];
    report(incidents);
    report(incidents);

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("asks nothing of a server this session may not read diagnostics from", () => {
    mocks.hasScope.mockReturnValueOnce(false);
    startSecurityKillToasts()();

    expect(mocks.readSummary).not.toHaveBeenCalled();
  });
});
