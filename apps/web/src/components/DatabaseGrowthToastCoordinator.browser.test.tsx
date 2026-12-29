import type { DatabaseStorageStatus } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

type Statuses = ReadonlyArray<ReturnType<typeof growingDatabase>>;

const mocks = vi.hoisted(() => ({
  statuses: null as unknown as import("effect/reactivity").Atom.Writable<Statuses>,
}));

vi.mock(import("../state/databaseStorage"), async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.statuses = Atom.make<Statuses>([]);
  return { databaseStatusesAtom: mocks.statuses } as never;
});
vi.mock(import("../state/presentation"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const original = await importOriginal();
  return {
    ...original,
    environmentSummaries: {
      ...original.environmentSummaries,
      identitiesAtom: Atom.make([
        { environmentId: "macbook", label: "MacBook" },
        { environmentId: "other-macbook", label: "MacBook" },
      ]),
    },
  } as never;
});

import "~/index.css";
import { GROWING_DATABASE_WARNING, growingDatabase } from "../../test/growingDatabase";
import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { startDatabaseGrowthToasts } from "./DatabaseGrowthToastCoordinator";
import { ToastProvider, toastManager } from "./ui/toast";

const TITLE = "MacBook could run out of disk space";
const notices = page.getByText(TITLE, { exact: true });
const estimate = (days: number) =>
  page.getByText(new RegExp(`Disk could be full in about ${days} days`));

const report = (...statuses: Statuses) => appAtomRegistry.set(mocks.statuses, statuses);
const macbook = (growthWarning?: DatabaseStorageStatus["growthWarning"]) =>
  growingDatabase("macbook", growthWarning);

/** Raises notices into a mounted toast stack, from a browser that has told of nothing yet. */
async function openApp() {
  await using stack = new AsyncDisposableStack();
  localStorage.clear();
  stack.defer(() => localStorage.clear());
  report();
  stack.use(await render(<ToastProvider>{null}</ToastProvider>));
  const addToast = stack.use(vi.spyOn(toastManager, "add"));
  const navigate = vi.fn(async () => {});
  const tabs: Array<() => void> = [];
  const openTab = () => {
    tabs.push(startDatabaseGrowthToasts({ navigate } as never));
  };
  const closeTabs = () => {
    for (const close of tabs.splice(0)) close();
  };
  stack.defer(closeTabs);
  openTab();
  const owned = stack.move();
  return {
    navigate,
    openTab,
    restart: async () => {
      closeTabs();
      // A closed tab holds no locks; what it stored must do.
      await expect.poll(async () => (await navigator.locks.query()).held).toEqual([]);
      openTab();
    },
    /** Counts notices raised so far. The browser answers lock requests in order, this one last. */
    raised: async () => {
      await navigator.locks.query();
      return addToast.mock.calls.length;
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

describe("startDatabaseGrowthToasts", () => {
  it("shows one notice per episode, also after the app starts again", async () => {
    await using app = await openApp();
    report(macbook());
    expect(await app.raised()).toBe(0);

    report(macbook({ startedAt: 1, daysLeft: 4 }));
    await expect.element(notices).toBeVisible();
    await expect.element(page.getByText(GROWING_DATABASE_WARNING)).toBeVisible();
    await page.getByRole("button", { name: "Open storage settings" }).click();
    expect(app.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/settings/maintenance",
      hash: "storage-database",
    });
    await expect.element(notices).not.toBeInTheDocument();

    await app.restart();
    expect(await app.raised()).toBe(1);
  });

  it("keeps the estimate of an open notice current and leaves a dismissed one closed", async () => {
    await using app = await openApp();
    report(macbook({ startedAt: 1, daysLeft: 4 }));
    await expect.element(estimate(4)).toBeVisible();

    report(macbook({ startedAt: 1, daysLeft: 2 }));
    await expect.element(estimate(2)).toBeVisible();
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(notices).not.toBeInTheDocument();

    report(macbook({ startedAt: 1, daysLeft: 3 }));
    expect(await app.raised()).toBe(1);
    await expect.element(notices).not.toBeInTheDocument();
  });

  it("takes the notice back once the pace falls, and tells of the next episode", async () => {
    await using app = await openApp();
    report(macbook({ startedAt: 1, daysLeft: 4 }));
    await expect.element(notices).toBeVisible();

    // A lost connection says nothing about the pace.
    report();
    expect(await app.raised()).toBe(1);
    await expect.element(notices).toBeVisible();

    report(macbook());
    await expect.element(notices).not.toBeInTheDocument();
    report(macbook({ startedAt: 2, daysLeft: 6 }));
    await expect.element(estimate(6)).toBeVisible();
  });

  it("tells of two machines with the same name apart", async () => {
    await using app = await openApp();
    report(
      macbook({ startedAt: 1, daysLeft: 4 }),
      growingDatabase("other-macbook", { startedAt: 1, daysLeft: 6 }),
    );
    await expect.element(estimate(4)).toBeInTheDocument();
    await expect.element(estimate(6)).toBeInTheDocument();

    report(macbook(), growingDatabase("other-macbook", { startedAt: 1, daysLeft: 6 }));
    await expect.element(estimate(4)).not.toBeInTheDocument();
    await expect.element(estimate(6)).toBeVisible();

    // Each machine's episode stays told.
    await app.restart();
    report(
      macbook({ startedAt: 1, daysLeft: 4 }),
      growingDatabase("other-macbook", { startedAt: 1, daysLeft: 6 }),
    );
    expect(await app.raised()).toBe(2);
  });

  it("shows one notice when two tabs see the episode at once", async () => {
    // Neither tab can see yet what the other stored.
    using _storage = vi.spyOn(Storage.prototype, "getItem").mockReturnValue(null);
    await using app = await openApp();
    app.openTab();
    report(macbook({ startedAt: 1, daysLeft: 4 }));
    await expect.element(notices).toBeVisible();
    expect(await app.raised()).toBe(1);
  });

  it("still shows the notice when the browser blocks storage and locks", async () => {
    using _errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const blocked = () => {
      throw new DOMException("Storage is blocked", "SecurityError");
    };
    using _reads = vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    using _writes = vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    using _locks = vi
      .spyOn(navigator.locks, "request")
      .mockRejectedValue(new DOMException("Locks are blocked", "SecurityError"));
    await using _app = await openApp();
    report(macbook({ startedAt: 1, daysLeft: 4 }));
    await expect.element(notices).toBeVisible();
  });

  it("still shows the notice where the browser has no locks", async () => {
    // Plain HTTP to another machine is not a secure context.
    using _locks = vi.spyOn(navigator, "locks", "get").mockReturnValue(undefined as never);
    await using _app = await openApp();
    report(macbook({ startedAt: 1, daysLeft: 4 }));
    await expect.element(notices).toBeVisible();
  });
});
