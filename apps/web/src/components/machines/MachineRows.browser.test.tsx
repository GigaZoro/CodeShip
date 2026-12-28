import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type HostResourcesSnapshot } from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { GROWING_DATABASE_WARNING, growingDatabase } from "../../../test/growingDatabase";
import { codexLimitPresentations } from "../../../test/limitPresentations";
import { act, fakeTimers, render } from "../../../test/render";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";
import { SidebarMachineStrip } from "../sidebar/SidebarMachineStrip";
import { SidebarNavRailFleetItem } from "../sidebar/SidebarNavRail";
import { SidebarMenu, SidebarProvider, useSidebar } from "../ui/sidebar";
import { MachineRows } from "./MachineRows";

const hostResourcePollInterval = 5_000;

const state = vi.hoisted(() => ({
  databases: [] as ReadonlyArray<ReturnType<typeof growingDatabase>>,
  machines: [] as readonly SidebarMachine[],
  machineListeners: new Set<() => void>(),
  snapshots: new Map<string, HostResourcesSnapshot>(),
  snapshotListeners: new Set<() => void>(),
  presentations: new Map() as LimitPresentations,
  pollResources: vi.fn(),
  reconnect: vi.fn(async () => {}),
}));

vi.mock("../../state/server", async (importOriginal) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/server")>();
  const load = Atom.family((environmentId: string) =>
    Atom.make((get) => {
      const read = () => {
        const snapshot = state.snapshots.get(environmentId);
        return snapshot ? AsyncResult.success(snapshot) : AsyncResult.initial();
      };
      const poll = () => state.pollResources(environmentId);
      poll();
      const timer = setInterval(poll, hostResourcePollInterval);
      const onSnapshot = () => get.setSelf(read());
      state.snapshotListeners.add(onSnapshot);
      get.addFinalizer(() => {
        clearInterval(timer);
        state.snapshotListeners.delete(onSnapshot);
      });
      return read();
    }),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: ({ environmentId }: { environmentId: string }) => load(environmentId),
    },
  };
});
vi.mock("../../state/databaseStorage", async () => {
  const { Atom } = await import("effect/reactivity");
  return { databaseStatusesAtom: Atom.make(() => state.databases) };
});
vi.mock("../../state/presentation", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsWithProvidersAtom: Atom.make(() => state.presentations),
    },
  };
});
// Subscribes like the real hook, so a mounted list hears about a later seed.
vi.mock("../sidebar/useSidebarMachines", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.machineListeners.add(listener);
    return () => void state.machineListeners.delete(listener);
  };
  return { useSidebarMachines: () => useSyncExternalStore(subscribe, () => state.machines) };
});
vi.mock("../../hooks/useReconnectEnvironment", () => ({
  useReconnectEnvironment: () => state.reconnect,
}));
// Pair again reads the saved machine to fill in the add-environment dialog it opens.
vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    readEnvironment: (environmentId: string) => {
      const entry = state.machines.find((candidate) => candidate.environmentId === environmentId);
      return entry
        ? { environmentId, label: entry.label, displayUrl: "http://server.test/" }
        : null;
    },
  };
});

function machine(label: string, overrides: Partial<SidebarMachine> = {}): SidebarMachine {
  return {
    environmentId: EnvironmentId.make(label.toLowerCase()),
    name: label,
    label,
    machineKind: "server",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
    ...overrides,
  };
}

const offline = { disconnected: true, availability: "offline" } as const;

function snapshot(diskUsed = 42): HostResourcesSnapshot {
  return {
    sampledAt: 0,
    cpuUtilization: 0.14,
    cpuCount: 8,
    availableMemoryBytes: 39,
    totalMemoryBytes: 100,
    swap: { totalBytes: 100, availableBytes: 100 },
    disk: { totalBytes: 100, availableBytes: 100 - diskUsed },
    uptimeSeconds: 90_000,
  };
}

/** Call at the top of each test: seeds the machines and their readings. */
function seed(machines: readonly SidebarMachine[], disks: Record<string, number> = {}) {
  state.reconnect.mockClear();
  state.pollResources.mockClear();
  state.presentations = new Map();
  state.databases = [];
  state.machines = machines;
  state.snapshots = new Map(
    machines
      .filter((entry) => entry.availability === "live")
      .map((entry) => [entry.environmentId, snapshot(disks[entry.label])]),
  );
  for (const listener of state.machineListeners) listener();
}

// The strip's link closes the mobile sheet, so it needs the sidebar it lives in.
const footerStrip = (
  <SidebarProvider>
    <SidebarMachineStrip />
  </SidebarProvider>
);
const railFleetItem = (
  <SidebarProvider>
    <SidebarMenu>
      <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
    </SidebarMenu>
  </SidebarProvider>
);

// Readings are cached per registry, so no test may share one.
function atoms() {
  const registry = AtomRegistry.make();
  return {
    wrap: (ui: ReactNode) => <RegistryContext value={registry}>{ui}</RegistryContext>,
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("keeps healthy machines to a quiet line and says that all are normal", async () => {
  seed([machine("Desk"), machine("Server")]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachineRows machines={state.machines} />));

  await expect.element(screen.getByRole("status")).toHaveTextContent("All 2 normal");
  expect(screen.getByText("CPU 14% · Mem 61% · Disk 42%").elements()).toHaveLength(2);
  expect(screen.getByRole("meter").elements()).toEqual([]);
  expect(screen.getByRole("button").elements()).toEqual([]);
});

it("draws one bar for a usage limit that is running out on a healthy machine", async () => {
  seed([machine("Desk")]);
  state.presentations = codexLimitPresentations("2026-11-21T12:00:00.000Z", [
    { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 95 },
  ]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachineRows machines={state.machines} />));

  await expect.element(screen.getByRole("status")).toHaveTextContent("1 machine needs attention");
  expect(screen.getByRole("meter").elements()).toHaveLength(1);
  const meter = screen.getByRole("meter", { name: "Codex Weekly 5% left, critical level" });
  await expect.element(meter).toBeVisible();
  expect(Number(meter.element().getAttribute("aria-valuenow"))).toBeCloseTo(5, 5);
});

it("draws exactly one bar, with icon and text, for a disk at 94%", async () => {
  seed([machine("Desk"), machine("Server")], { Server: 94 });
  using store = atoms();
  await using screen = await render(store.wrap(<MachineRows machines={state.machines} />));

  await expect.element(screen.getByRole("status")).toHaveTextContent("1 machine needs attention");
  expect(screen.getByRole("meter").elements()).toHaveLength(1);
  const meter = screen.getByRole("meter", { name: "Disk 6 B free of 100 B, critical level" });
  await expect.element(meter).toBeVisible();
  await expect.element(meter).toMatchTextContent("Disk6 B free of 100 B");
  expect(meter.element().querySelector(".lucide-octagon-alert")).toBeVisible();
});

it("needs attention while the database could soon fill the disk", async () => {
  seed([machine("Desk"), machine("Server")]);
  state.databases = [
    growingDatabase("desk"),
    growingDatabase("server", { startedAt: 1, daysLeft: 4 }),
  ];
  using store = atoms();
  await using screen = await render(store.wrap(<MachineRows machines={state.machines} />));

  await expect.element(screen.getByRole("status")).toHaveTextContent("1 machine needs attention");
  await expect.element(screen.getByText(GROWING_DATABASE_WARNING)).toBeVisible();
});

it("does not report a switched-off machine, and counts an unanswered one as unchecked", async () => {
  const off = machine("Laptop", { ...offline, enabled: false });
  seed([machine("Desk"), off]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachineRows machines={state.machines} />));
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("1 machine normal · 1 switched off");
  await expect.element(screen.getByRole("button", { name: "Switch on" })).toBeVisible();

  seed([machine("Desk"), machine("Server", { availability: "connecting" })]);
  await screen.rerender(store.wrap(<MachineRows machines={state.machines} />));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Checking machines…");

  seed([machine("Desk")]);
  await screen.rerender(store.wrap(<MachineRows machines={state.machines} />));
  await expect.element(screen.getByRole("status")).toHaveTextContent("1 machine normal");
});

it("reaches Reconnect from the rail Machines item by keyboard alone", async () => {
  seed([machine("Desk"), machine("Server", offline)]);
  const openMonitoring = vi.fn();
  using store = atoms();
  await using screen = await render(
    store.wrap(
      <SidebarProvider>
        <button type="button">Before the rail</button>
        <SidebarMenu>
          <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={openMonitoring} />
        </SidebarMenu>
      </SidebarProvider>,
    ),
  );
  const trigger = screen.getByRole("button", { name: "Fleet" });

  (screen.getByRole("button", { name: "Before the rail" }).element() as HTMLElement).focus();
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await expect.element(page.getByText("Fleet", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  // The closed rail does not follow machines.
  expect(state.machineListeners.size).toBe(0);
  await userEvent.keyboard("{Enter}");

  const popover = page.getByRole("dialog", { name: "Machines" });
  const reconnect = popover.getByRole("button", { name: "Reconnect" });
  await expect.element(reconnect).toHaveFocus();
  await expect.element(reconnect).toHaveAccessibleDescription("Server");
  expect(state.machineListeners.size).toBeGreaterThan(0);
  await expect.element(popover.getByRole("status")).toHaveTextContent("1 machine needs attention");
  expect(await axeViolations(popover.element())).toEqual([]);
  await userEvent.keyboard("{Enter}");
  expect(state.reconnect).toHaveBeenCalledExactlyOnceWith("server");

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  expect(openMonitoring).not.toHaveBeenCalled();
  await expect.poll(() => state.machineListeners.size).toBe(0);

  await userEvent.keyboard("{Enter}");
  await expect.element(reconnect).toHaveFocus();
  await userEvent.tab();
  await userEvent.tab();
  const link = popover.getByRole("link", { name: "All machines and pairing" });
  await expect.element(link).toHaveAttribute("href", "/machines");
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(screen.router?.state.location.pathname).toBe("/machines");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("keeps focus in the popover when a machine comes back and its Reconnect leaves", async () => {
  seed([machine("Desk"), machine("Server", offline)]);
  using store = atoms();
  await using screen = await render(
    store.wrap(
      <SidebarProvider>
        <SidebarMenu>
          <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
        </SidebarMenu>
      </SidebarProvider>,
    ),
  );
  await screen.getByRole("button", { name: "Fleet" }).click();
  const popover = page.getByRole("dialog", { name: "Machines" });
  const reconnect = popover.getByRole("button", { name: "Reconnect" });
  (reconnect.element() as HTMLElement).focus();

  seed([machine("Desk"), machine("Server")]);

  await expect.element(reconnect).not.toBeInTheDocument();
  await expect.element(popover.getByRole("status")).toHaveTextContent("All 2 normal");
  await expect.poll(() => popover.element().contains(document.activeElement)).toBe(true);
});

it("opens the footer strip's machines in an accessible popover", async () => {
  seed([machine("Desk"), machine("Server", { ...offline, lastSeenAt: 0 })], { Desk: 85 });
  using store = atoms();
  await using screen = await render(store.wrap(footerStrip));
  const trigger = screen.getByRole("button", { name: /^Machines:/ });
  await trigger.click();

  const popover = page.getByRole("dialog", { name: "Machines" });
  await expect.element(popover.getByRole("status")).toHaveTextContent("2 machines need attention");
  expect(popover.getByRole("meter").elements()).toHaveLength(1);
  await expect.element(popover.getByRole("button", { name: "Reconnect" })).toBeVisible();
  expect(await axeViolations(popover.element())).toEqual([]);

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();

  await userEvent.keyboard("{Enter}");
  await expect.element(popover.getByRole("button", { name: "Reconnect" })).toHaveFocus();
  await userEvent.tab();
  const link = popover.getByRole("link", { name: "All machines and pairing" });
  await expect.element(link).toHaveAttribute("href", "/machines");
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(screen.router?.state.location.pathname).toBe("/machines");
  await expect.element(popover).not.toBeInTheDocument();
});

it.each([
  { name: "footer strip", ui: footerStrip, trigger: /^Machines:/ },
  { name: "rail Machines popover", ui: railFleetItem, trigger: "Fleet" },
])("polls host resources only while the $name is open", async ({ ui, trigger }) => {
  seed([machine("Desk"), machine("Server")]);
  using _timers = fakeTimers();
  using store = atoms();
  await using screen = await render(store.wrap(ui));
  const advancePoll = () => act(() => vi.advanceTimersByTimeAsync(hostResourcePollInterval + 1));

  await advancePoll();
  expect(state.pollResources).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: trigger }).click();
  const popover = page.getByRole("dialog", { name: "Machines" });
  await expect.element(popover.getByRole("status")).toHaveTextContent("All 2 normal");
  const callsOnOpen = state.pollResources.mock.calls.length;
  expect(callsOnOpen).toBeGreaterThan(0);
  await advancePoll();
  expect(state.pollResources.mock.calls.length).toBeGreaterThan(callsOnOpen);

  await userEvent.keyboard("{Escape}");
  await expect.element(popover).not.toBeInTheDocument();
  const callsOnClose = state.pollResources.mock.calls.length;
  await advancePoll();
  expect(state.pollResources).toHaveBeenCalledTimes(callsOnClose);

  await screen.getByRole("button", { name: trigger }).click();
  await expect.element(popover.getByRole("status")).toHaveTextContent("All 2 normal");
  await screen.unmount();
  const callsOnUnmount = state.pollResources.mock.calls.length;
  await advancePoll();
  expect(state.pollResources).toHaveBeenCalledTimes(callsOnUnmount);
});

it("does not reopen the footer popover, or poll, when a second machine returns", async () => {
  seed([machine("Desk"), machine("Server")]);
  using _timers = fakeTimers();
  using store = atoms();
  await using screen = await render(store.wrap(footerStrip));
  const advancePoll = () => act(() => vi.advanceTimersByTimeAsync(hostResourcePollInterval + 1));
  await screen.getByRole("button", { name: /^Machines:/ }).click();
  await expect.element(page.getByRole("dialog", { name: "Machines" })).toBeVisible();

  await act(() => seed([machine("Desk")]));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await act(() => seed([machine("Desk"), machine("Server")]));
  await expect.element(screen.getByRole("button", { name: /^Machines:/ })).toBeVisible();
  await advancePoll();

  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.pollResources).not.toHaveBeenCalled();
});

function MobileSheetProbe() {
  const { openMobile, setOpenMobile } = useSidebar();
  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {openMobile ? "Sheet open" : "Sheet closed"}
    </button>
  );
}

it.each([
  { name: "footer strip", ui: <SidebarMachineStrip />, trigger: /^Machines:/ },
  {
    name: "rail Machines popover",
    ui: (
      <SidebarMenu>
        <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
      </SidebarMenu>
    ),
    trigger: "Fleet",
  },
])("closes the mobile sidebar when the $name link opens Machines", async ({ ui, trigger }) => {
  await page.viewport(390, 844);
  seed([machine("Desk"), machine("Server")]);
  using store = atoms();
  await using screen = await render(
    store.wrap(
      <SidebarProvider>
        <MobileSheetProbe />
        {ui}
      </SidebarProvider>,
    ),
  );
  await screen.getByRole("button", { name: "Sheet closed" }).click();
  await expect.element(screen.getByRole("button", { name: "Sheet open" })).toBeVisible();

  await screen.getByRole("button", { name: trigger }).click();
  await page
    .getByRole("dialog", { name: "Machines" })
    .getByRole("link", { name: "All machines and pairing" })
    .click();

  expect(screen.router?.state.location.pathname).toBe("/machines");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeVisible();
});

it.each([
  { name: "its link", target: "link" },
  { name: "the dialog itself", target: "dialog" },
] as const)(
  "moves focus to the rail's Fleet button when the footer strip leaves with focus on $name",
  async ({ target }) => {
    seed([machine("Desk"), machine("Server")]);
    using store = atoms();
    await using screen = await render(
      store.wrap(
        <SidebarProvider>
          <SidebarMenu>
            <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
          </SidebarMenu>
          <SidebarMachineStrip />
        </SidebarProvider>,
      ),
    );
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const dialog = page.getByRole("dialog", { name: "Machines" });
    const focused =
      target === "dialog" ? dialog : dialog.getByRole("link", { name: "All machines and pairing" });
    (focused.element() as HTMLElement).focus();
    await expect.element(focused).toHaveFocus();

    await act(() => seed([machine("Desk")]));

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Fleet" })).toHaveFocus();
  },
);

it.each([
  {
    name: "rail Machines popover",
    trigger: "Fleet",
    renderTrigger: () => (
      <div className="fixed bottom-16 left-2">
        <SidebarMenu>
          <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
        </SidebarMenu>
      </div>
    ),
  },
  {
    name: "footer strip popover",
    trigger: /^Machines:/,
    renderTrigger: () => (
      <div className="fixed right-2 bottom-2 left-2">
        <SidebarMachineStrip />
      </div>
    ),
  },
])(
  "repositions and scrolls the $name inside the viewport when resources expand it",
  async ({ trigger, renderTrigger }) => {
    const machines = [
      machine("EPUAVINW04C6"),
      machine("CPC-Andri-KOK38"),
      machine("MacBook Pro - Andrii"),
      machine("Zoro-PC"),
      machine("Fifth-Box"),
    ];
    const overloadedSnapshots = () =>
      new Map(
        machines.map((entry) => [
          entry.environmentId,
          {
            sampledAt: 0,
            cpuUtilization: 0.97,
            cpuCount: 8,
            availableMemoryBytes: 5,
            totalMemoryBytes: 100,
            swap: { totalBytes: 100, availableBytes: 10 },
            disk: { totalBytes: 100, availableBytes: 5 },
            uptimeSeconds: 90_000,
          },
        ]),
      );

    for (const height of [800, 520]) {
      await page.viewport(1024, height);
      seed(machines);
      state.snapshots = new Map();
      using store = atoms();
      await using screen = await render(
        store.wrap(<SidebarProvider>{renderTrigger()}</SidebarProvider>),
      );

      await screen.getByRole("button", { name: trigger }).click();
      const popover = page.getByRole("dialog", { name: "Machines" });
      await expect.element(popover.getByRole("status")).toHaveTextContent("Checking machines…");

      await act(() => {
        state.snapshots = overloadedSnapshots();
        for (const listener of state.snapshotListeners) listener();
      });

      await expect
        .element(popover.getByRole("status"))
        .toHaveTextContent("5 machines need attention");
      const popup = popover.element() as HTMLElement;
      const viewport = popup.querySelector<HTMLElement>('[data-slot="popover-viewport"]');
      expect(viewport).not.toBeNull();
      await expect.poll(() => popup.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      await expect
        .poll(() => popup.getBoundingClientRect().bottom)
        .toBeLessThanOrEqual(window.innerHeight);

      if (height === 520) {
        expect(viewport!.scrollHeight).toBeGreaterThan(viewport!.clientHeight);
        viewport!.scrollTop = viewport!.scrollHeight;
        await expect.element(popover.getByText("Fifth-Box")).toBeVisible();
        await expect
          .element(popover.getByRole("link", { name: "All machines and pairing" }))
          .toBeVisible();
      }
    }
  },
);

it("surfaces stopped local Tailscale in MachineRows and SidebarMachineStrip instead of plain Offline", async () => {
  seed([
    machine("Desk"),
    machine("zoro-vps", {
      ...offline,
      localTailscaleUnavailableReason: "not-running",
    }),
  ]);
  using store = atoms();
  await using rowsScreen = await render(store.wrap(<MachineRows machines={state.machines} />));

  await expect
    .element(rowsScreen.getByText("Tailscale is not running on this device"))
    .toBeVisible();
  expect(await axeViolations(rowsScreen.container)).toEqual([]);

  await using stripScreen = await render(store.wrap(footerStrip));
  await expect
    .element(
      stripScreen
        .getByRole("button", { name: /zoro-vps Tailscale stopped/ })
        .getByText("zoro-vps: Tailscale stopped"),
    )
    .toBeVisible();
});

it.each([
  { name: "footer strip", ui: footerStrip, trigger: /^Machines:/ },
  { name: "rail Machines popover", ui: railFleetItem, trigger: "Fleet" },
])(
  "closes the $name when Pair again sends the user to pair in Settings",
  async ({ ui, trigger }) => {
    seed([machine("Desk"), machine("Server", { ...offline, needsPairing: true })]);
    using store = atoms();
    await using screen = await render(store.wrap(ui));
    await screen.getByRole("button", { name: trigger }).click();
    const popover = page.getByRole("dialog", { name: "Machines" });

    await popover.getByRole("button", { name: "Pair again" }).click();

    await expect.poll(() => screen.router?.state.location.pathname).toBe("/settings/connections");
    await expect.element(popover).not.toBeInTheDocument();
  },
);

it.each([
  { name: "footer strip", ui: <SidebarMachineStrip />, trigger: /^Machines:/ },
  {
    name: "rail Machines popover",
    ui: (
      <SidebarMenu>
        <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
      </SidebarMenu>
    ),
    trigger: "Fleet",
  },
])(
  "closes the mobile sidebar when Pair again in the $name opens Settings",
  async ({ ui, trigger }) => {
    await page.viewport(390, 844);
    seed([machine("Desk"), machine("Server", { ...offline, needsPairing: true })]);
    using store = atoms();
    await using screen = await render(
      store.wrap(
        <SidebarProvider>
          <MobileSheetProbe />
          {ui}
        </SidebarProvider>,
      ),
    );
    await screen.getByRole("button", { name: "Sheet closed" }).click();
    await screen.getByRole("button", { name: trigger }).click();

    await page
      .getByRole("dialog", { name: "Machines" })
      .getByRole("button", { name: "Pair again" })
      .click();

    await expect.poll(() => screen.router?.state.location.pathname).toBe("/settings/connections");
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeVisible();
  },
);
