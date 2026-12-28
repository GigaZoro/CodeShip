import type { DatabaseStorageStatus } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Statuses = ReadonlyArray<ReturnType<typeof growingDatabase>>;

const mocks = vi.hoisted(() => ({
  statuses: null as unknown as import("effect/reactivity").Atom.Writable<Statuses>,
  addToast:
    vi.fn<
      (toast: {
        readonly title?: unknown;
        readonly description?: unknown;
        readonly actionProps?: { readonly onClick: () => void };
      }) => string
    >(),
  closeToast: vi.fn(),
  navigate: vi.fn(async () => {}),
}));

vi.mock(import("../state/databaseStorage"), async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.statuses = Atom.make<Statuses>([]);
  return { databaseStatusesAtom: mocks.statuses } as never;
});
vi.mock(import("../state/presentation"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSummaries: {
      identitiesAtom: Atom.make([{ environmentId: "macbook", label: "MacBook" }]),
    },
  } as never;
});
vi.mock(
  import("./ui/toast"),
  () => ({ toastManager: { add: mocks.addToast, close: mocks.closeToast } }) as never,
);

import { GROWING_DATABASE_WARNING, growingDatabase } from "../../test/growingDatabase";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { startDatabaseGrowthToasts } from "./DatabaseGrowthToastCoordinator";

const report = (growthWarning?: DatabaseStorageStatus["growthWarning"]) =>
  appAtomRegistry.set(mocks.statuses, [growingDatabase("macbook", growthWarning)]);
const start = () => startDatabaseGrowthToasts({ navigate: mocks.navigate } as never);

describe("startDatabaseGrowthToasts", () => {
  let stop = () => {};
  beforeEach(() => {
    removeLocalStorageItem("t3code:database-growth-notified:v1");
    vi.clearAllMocks();
    mocks.addToast.mockReturnValue("toast-1");
    appAtomRegistry.set(mocks.statuses, []);
    stop = start();
  });
  afterEach(() => stop());

  it("shows one notice per episode with the size, growth and days left", () => {
    report({ startedAt: 1, daysLeft: 4 });
    report({ startedAt: 1, daysLeft: 3 });
    // Another start of the app.
    stop();
    stop = start();
    report({ startedAt: 1, daysLeft: 2 });

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    const [toast] = mocks.addToast.mock.calls[0]!;
    expect(toast.title).toBe("MacBook could run out of disk space");
    expect(toast.description).toBe(GROWING_DATABASE_WARNING);
    toast.actionProps!.onClick();
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/settings/maintenance",
      hash: "storage-database",
    });
  });

  it("takes the notice back once the pace falls, and tells of the next episode", () => {
    report({ startedAt: 1, daysLeft: 4 });
    // A lost connection says nothing about the pace.
    appAtomRegistry.set(mocks.statuses, []);
    expect(mocks.closeToast).not.toHaveBeenCalled();
    report();
    expect(mocks.closeToast).toHaveBeenCalledExactlyOnceWith("toast-1");
    report({ startedAt: 2, daysLeft: 6 });
    expect(mocks.addToast).toHaveBeenCalledTimes(2);
  });

  it("says nothing while the server does not warn", () => {
    report();
    expect(mocks.addToast).not.toHaveBeenCalled();
  });
});
