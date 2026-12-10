import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { installLocalUpdate, SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
// The pill only renders in the desktop app.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("./useUpdateEverything", () => ({
  isHostedByThisApp: () => false,
  useUpdateEverything: () => ({
    hasUpdates: mocks.hasUpdates,
    summary: "Update everything",
    version: null,
    rows: mocks.rows,
    restarts: [],
  }),
}));

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    hasUpdates = false,
    rows = [],
  }: { hasUpdates?: boolean; rows?: ReadonlyArray<UpdateEverythingRow> } = {},
) {
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });
});

describe("SidebarUpdatePill release notes view", () => {
  const LONG_CHANGE =
    "Maintainers: while the weekly upstream sync resolves conflicts, other changes to those files, and to the files that import them, wait to land. land and the pre-push check name the time the hold ends; every other change lands as before.";

  async function openNotes() {
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());
  }

  // regression: one release headed "What's changed", the others a bare version, with times that read "14h ago"
  it("heads every release with its version and an absolute time", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 1, 21, 0).getTime());
    setup({
      ...nightlyUpdate([
        {
          version: "2026.1201.10",
          releasedAt: new Date(2026, 11, 1, 7, 0).toISOString(),
          items: ["Newer change."],
          totalItems: 1,
        },
        {
          version: "2026.1130.9",
          releasedAt: "2026-11-30",
          items: ["Older change."],
          totalItems: 1,
        },
      ]),
      availableVersion: "2026.1201.10",
    });
    await using _screen = await render(<SidebarUpdatePill />);
    await openNotes();

    const headings = [...document.querySelectorAll('[aria-label="Update release notes"] h3')].map(
      (heading) => heading.textContent,
    );
    expect(headings).toEqual([
      expect.stringMatching(/^2026\.1201\.10 · today at .+ · 14h ago$/),
      "2026.1130.9 · yesterday",
    ]);
  });

  it("leaves out the age of a release known only by its build day", async () => {
    setup({
      ...nightlyUpdate([
        { version: "2026.1130.9", releasedAt: "2026-11-30", items: ["A change."], totalItems: 1 },
      ]),
      availableVersion: "2026.1130.9",
    });
    await using _screen = await render(<SidebarUpdatePill />);
    await openNotes();

    expect(document.querySelector("h3 span")).toBeNull();
  });

  // regression: changes were cut at 220 characters ("every other chang...")
  it("shows a long change in full", async () => {
    setup(nightlyUpdate([{ version: "0.0.50-nightly.2", items: [LONG_CHANGE], totalItems: 1 }]));
    await using _screen = await render(<SidebarUpdatePill />);
    await openNotes();

    await expect.element(page.getByText(LONG_CHANGE, { exact: true })).toBeVisible();
  });

  it("counts only the changes it dropped as more on GitHub", async () => {
    setup(nightlyUpdate([{ version: "0.0.50-nightly.2", items: ["One."], totalItems: 3 }]));
    await using _screen = await render(<SidebarUpdatePill />);
    await openNotes();

    await expect.element(page.getByText("2 more changes on GitHub")).toBeVisible();
  });
});

describe("SidebarUpdatePill visibility", () => {
  it("shows no button until an update is found", async () => {
    setup({ ...nightlyUpdate([]), status: "up-to-date", availableVersion: null });
    await using screen = await render(<SidebarUpdatePill />);
    expect(document.querySelector("button")).toBeNull();

    await publish(nightlyUpdate([]));
    await expect
      .element(screen.getByRole("button", { name: "Update 0.0.50-nightly.2 ready to download" }))
      .toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("does not refocus the update button after a pointer cancel", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();

    await userEvent.click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it("returns focus to the update button after Escape", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
  });

  it("exposes the machines as a table with each value in its column", async () => {
    const label = "DESKTOP-WORKSTATION-UPSTAIRS";
    setup(null, {
      hasUpdates: true,
      rows: [{ environmentId: null, label, app: "this-app", skipped: null, providers: ["Claude"] }],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const table = page.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Machine" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "T3.CodeShip" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "Providers" })).toBeVisible();
    const row = table.getByRole("row", { name: new RegExp(label) });
    await expect.element(row.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect.element(row.getByRole("cell", { name: "Claude", exact: true })).toBeVisible();
  });
});

describe("SidebarUpdatePill lost installer", () => {
  const lostInstaller: DesktopUpdateState = {
    ...nightlyUpdate([]),
    status: "error",
    message: "The downloaded installer is missing. Check for updates again.",
    errorContext: "install",
  };

  function stubDesktopBridge(bridge: Partial<DesktopBridge>): Disposable {
    window.desktopBridge = bridge as DesktopBridge;
    return { [Symbol.dispose]: () => delete window.desktopBridge };
  }

  it("checks for updates again from the update button", async () => {
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: lostInstaller }));
    using _bridge = stubDesktopBridge({ checkForUpdate });
    setup(lostInstaller);
    await using screen = await render(<SidebarUpdatePill />);

    await userEvent.click(
      screen.getByRole("button", {
        name: "The downloaded installer is missing. Check for updates again.",
      }),
    );

    await vi.waitFor(() => expect(checkForUpdate).toHaveBeenCalledOnce());
  });

  it("does not announce a download when the desktop refuses an install without one", async () => {
    const add = vi.spyOn(toastManager, "add");
    using _restore = { [Symbol.dispose]: () => add.mockRestore() };
    const bridge = {
      installUpdate: async () => ({ accepted: false, completed: false, state: lostInstaller }),
      onUpdateState: () => () => {},
    } as unknown as DesktopBridge;

    const installed = await installLocalUpdate(bridge);

    expect({ installed, toasts: add.mock.calls.length }).toEqual({ installed: false, toasts: 0 });
  });
});
