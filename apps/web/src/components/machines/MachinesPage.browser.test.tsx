import { RegistryContext } from "@effect/atom-react";
import {
  combineManualSteps,
  type ManualStepsView,
} from "@t3tools/client-runtime/state/manualSteps";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type HostResourcesSnapshot,
  type ManualStep,
} from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { GROWING_DATABASE_WARNING, growingDatabase } from "../../../test/growingDatabase";
import { codexLimitPresentations } from "../../../test/limitPresentations";
import { render } from "../../../test/render";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";
import { SidebarProvider } from "../ui/sidebar";
import { MachinesPage } from "./MachinesPage";

const state = vi.hoisted(() => ({
  databases: [] as ReadonlyArray<ReturnType<typeof growingDatabase>>,
  machines: [] as readonly SidebarMachine[],
  snapshots: new Map<string, HostResourcesSnapshot>(),
  presentations: new Map() as LimitPresentations,
  threadCounts: new Map<string, { working: number; needsYou: number } | null>(),
  manualView: { status: "loading" } as ManualStepsView,
}));

vi.mock("../../state/server", async (importOriginal) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/server")>();
  const load = Atom.family((environmentId: string) =>
    Atom.make(() => {
      const snapshot = state.snapshots.get(environmentId);
      return snapshot ? AsyncResult.success(snapshot) : AsyncResult.initial();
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
vi.mock("../sidebar/useSidebarMachines", () => ({ useSidebarMachines: () => state.machines }));
vi.mock("../../hooks/useReconnectEnvironment", () => ({ useReconnectEnvironment: () => vi.fn() }));
vi.mock("./machineThreadCounts", async () => {
  const { Atom } = await import("effect/reactivity");
  return { machineThreadCountsAtom: () => Atom.make(() => state.threadCounts) };
});
vi.mock("../../state/manualSteps", () => ({
  useManualSteps: () => ({
    state: { view: state.manualView, refreshing: false },
    refresh: () => {},
  }),
}));

const checkedAt = "2026-12-12T10:00:00.000Z";
function step(machine: string, threadId: string): ManualStep {
  return {
    threadId,
    title: threadId,
    step: threadId,
    kind: "hands-on",
    machine,
    updatedAt: checkedAt,
    url: `https://thread.page/app/threads/${threadId}`,
  };
}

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

function snapshot(cpu: number, diskUsed: number): HostResourcesSnapshot {
  return {
    sampledAt: 0,
    cpuUtilization: cpu,
    cpuCount: 8,
    availableMemoryBytes: 39,
    totalMemoryBytes: 100,
    swap: { totalBytes: 100, availableBytes: 100 },
    disk: { totalBytes: 100, availableBytes: 100 - diskUsed },
    uptimeSeconds: 90_000,
  };
}

/** A desktop window, so no column is clipped by the table's scroller while axe judges contrast. */
async function seed() {
  await page.viewport(1440, 900);
  state.databases = [];
  state.machines = [
    machine("Desk"),
    machine("Server"),
    machine("Laptop", { disconnected: true, availability: "offline" }),
  ];
  state.snapshots = new Map([
    ["desk", snapshot(0.14, 42)],
    ["server", snapshot(0.8, 60)],
  ]);
  state.threadCounts = new Map([
    ["desk", { working: 2, needsYou: 0 }],
    ["server", { working: 5, needsYou: 1 }],
    ["laptop", { working: 1, needsYou: 0 }],
  ]);
  state.manualView = combineManualSteps([
    { status: "listed", checkedAt, steps: ["a", "b", "c"].map((id) => step("desk", id)) },
  ]);
}

function atoms() {
  const registry = AtomRegistry.make();
  return {
    wrap: (ui: ReactNode) => (
      <RegistryContext value={registry}>
        <SidebarProvider>{ui}</SidebarProvider>
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const COLUMNS = [
  "Machine",
  "State",
  "Working",
  "Needs you",
  "Manual",
  "CPU",
  "Mem",
  "Disk free",
  "Tightest limit",
  "Actions",
];

it("shows a row per machine under every column header, with a caption", async () => {
  await seed();
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const table = screen.getByRole("table", { name: "Machines" });
  await expect.element(table).toBeVisible();
  for (const name of COLUMNS) {
    await expect.element(screen.getByRole("columnheader", { name })).toBeVisible();
  }
  // Header row plus one row per machine.
  expect(screen.getByRole("row").elements()).toHaveLength(4);
  const server = screen.getByRole("row", { name: /Server/ });
  await expect.element(server.getByRole("cell").nth(2)).toHaveTextContent("5");
  await expect.element(server.getByRole("cell").nth(3)).toHaveTextContent("1");
  await expect
    .element(screen.getByRole("row", { name: /Desk/ }).getByRole("cell").nth(4))
    .toHaveTextContent("3");
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("marks an offline machine's counts as last known in visible text, not only by colour", async () => {
  await seed();
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const working = screen
    .getByRole("row", { name: /Laptop/ })
    .getByRole("cell")
    .nth(2);
  await expect.element(working).toHaveTextContent("1 (last known)");
  const marker = working.getByText("(last known)").element();
  expect(marker.getBoundingClientRect().width).toBeGreaterThan(1);
  await expect
    .element(
      screen
        .getByRole("row", { name: /Server/ })
        .getByRole("cell")
        .nth(2),
    )
    .not.toHaveTextContent("last known");
});

it("sorts by a column from a real button in its header and says so with aria-sort", async () => {
  await seed();
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });
  const rowNames = () =>
    screen
      .getByRole("row")
      .elements()
      .slice(1)
      .map((row) => row.querySelector("[data-machine-name]")?.textContent);

  const machineHeader = screen.getByRole("columnheader", { name: "Machine" });
  await expect.element(machineHeader).toHaveAttribute("aria-sort", "ascending");
  expect(rowNames()).toEqual(["Desk", "Laptop", "Server"]);

  // Counts start with the most.
  const working = screen.getByRole("columnheader", { name: "Working" });
  await expect.element(working).toHaveAttribute("aria-sort", "none");
  await working.getByRole("button", { name: "Working" }).click();
  await expect.element(working).toHaveAttribute("aria-sort", "descending");
  await expect.element(machineHeader).toHaveAttribute("aria-sort", "none");
  expect(rowNames()).toEqual(["Server", "Desk", "Laptop"]);

  await working.getByRole("button", { name: "Working" }).click();
  await expect.element(working).toHaveAttribute("aria-sort", "ascending");
  expect(rowNames()).toEqual(["Laptop", "Desk", "Server"]);

  // The offline machine has no CPU reading, so it stays last in either direction.
  const cpu = screen.getByRole("columnheader", { name: "CPU" });
  await cpu.getByRole("button", { name: "CPU" }).click();
  expect(rowNames()).toEqual(["Server", "Desk", "Laptop"]);
  await cpu.getByRole("button", { name: "CPU" }).click();
  await expect.element(cpu).toHaveAttribute("aria-sort", "ascending");
  expect(rowNames()).toEqual(["Desk", "Server", "Laptop"]);
});

it("expands a machine's swap, uptime and links from a disclosure button", async () => {
  await seed();
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const toggle = screen.getByRole("button", { name: "Details for Desk" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Up 1d 1h")).not.toBeInTheDocument();

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  const panelId = toggle.element().getAttribute("aria-controls");
  expect(panelId).toBeTruthy();
  expect(document.getElementById(panelId!)).not.toBeNull();
  await expect.element(screen.getByText("Up 1d 1h")).toBeVisible();
  await expect.element(screen.getByText("Swap")).toBeVisible();
  expect(await axeViolations(screen.container)).toEqual([]);

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
});

it("links to Machines & access from the header and keeps the table inside its own scroller", async () => {
  await seed();
  await page.viewport(390, 844);
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const link = screen.getByRole("link", { name: "Machines & access" });
  await expect.element(link).toHaveAttribute("href", "/settings/connections");
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  const container = screen.container.querySelector("[data-slot=table-container]")!;
  expect(container.scrollWidth).toBeGreaterThan(container.clientWidth);
});

it("tells you to add a machine when there are none", async () => {
  state.machines = [];
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });
  await expect.element(screen.getByText("No machines connected")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Machines & access" }))
    .toHaveAttribute("href", "/settings/connections");
});

function manualCell(screen: Awaited<ReturnType<typeof render>>, row: RegExp) {
  return screen.getByRole("row", { name: row }).getByRole("cell").nth(4);
}

it("keeps a token refusal in the Manual column while another machine lists steps", async () => {
  await seed();
  state.manualView = combineManualSteps([
    { status: "listed", checkedAt, steps: [step("desk", "a"), step("desk", "b")] },
    {
      status: "failed",
      reason: "token-rejected",
      machine: "Server",
      environmentId: EnvironmentId.make("server"),
    },
  ]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });
  await expect.element(manualCell(screen, /Desk/)).toHaveTextContent("2");
  await expect.element(manualCell(screen, /Server/)).toHaveTextContent("1");
});

it("counts manual steps by the machine's own name, however the steps spell it", async () => {
  await page.viewport(1440, 900);
  // Two machines named Desk are told apart by an address in their label, not in their name.
  state.machines = [
    machine("Desk (host-a)", { name: "Desk" }),
    machine("Desk (host-b)", { name: "Desk" }),
    machine("Build-01"),
  ];
  state.manualView = combineManualSteps(
    [
      {
        status: "listed",
        checkedAt,
        steps: [step("Desk", "a"), step("Desk", "b"), step("build_01", "c")],
      },
    ],
    [
      {
        status: "listed",
        environmentId: EnvironmentId.make("desk"),
        steps: [
          {
            id: "login",
            machine: "Desk",
            kind: "signed-out",
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
          },
        ],
      },
    ],
  );
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  await expect.element(manualCell(screen, /host-a/)).toHaveTextContent("3");
  await expect.element(manualCell(screen, /host-b/)).toHaveTextContent("3");
  await expect.element(manualCell(screen, /Build-01/)).toHaveTextContent("1");
});

it("shows a machine with no thread snapshot as unreported, not as zero", async () => {
  await page.viewport(1440, 900);
  state.machines = [machine("Fresh"), machine("Empty")];
  state.threadCounts = new Map([
    ["fresh", null],
    ["empty", { working: 0, needsYou: 0 }],
  ]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const fresh = screen.getByRole("row", { name: /Fresh/ }).getByRole("cell");
  await expect.element(fresh.nth(2)).toHaveTextContent("-Not reported");
  await expect.element(fresh.nth(3)).toHaveTextContent("-Not reported");
  const empty = screen.getByRole("row", { name: /Empty/ }).getByRole("cell");
  await expect.element(empty.nth(2)).toHaveTextContent("0");
});

it("fills the Disk free meter with the space left, warning on the space used", async () => {
  await page.viewport(1440, 900);
  state.machines = [machine("Desk")];
  state.snapshots = new Map([["desk", snapshot(0.1, 95)]]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const meter = screen.getByRole("row", { name: /Desk/ }).getByRole("meter").nth(2);
  expect(Number(meter.element().getAttribute("aria-valuenow"))).toBeCloseTo(5, 5);
  // 95% used is past the critical line, so the meter is flagged although it is nearly empty.
  await expect.element(meter).toHaveAccessibleName(/critical level/);
});

it("fills the Tightest limit meter with the quota left, so bar, value and text agree", async () => {
  await page.viewport(1440, 900);
  state.machines = [machine("Desk")];
  state.snapshots = new Map([["desk", snapshot(0.1, 40)]]);
  state.presentations = codexLimitPresentations("2026-11-21T12:00:00.000Z", [
    { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 95 },
  ]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const meter = screen.getByRole("row", { name: /Desk/ }).getByRole("meter").nth(3);
  await expect.element(meter).toHaveAccessibleName("Codex Weekly 5% left, critical level");
  expect(Number(meter.element().getAttribute("aria-valuenow"))).toBeCloseTo(5, 5);
  expect(meter.element().getAttribute("aria-valuetext")).toBe("5% left");
});

it("says in the State column that the database could soon fill the disk", async () => {
  await seed();
  state.databases = [growingDatabase("desk", { startedAt: 1, daysLeft: 4 })];
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const desk = screen.getByRole("row", { name: /Desk/ });
  await expect.element(desk.getByText("Needs attention")).toBeVisible();
  await expect.element(desk.getByText(GROWING_DATABASE_WARNING)).toBeVisible();
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("explains when local Tailscale is stopped in the State column", async () => {
  await page.viewport(1440, 900);
  state.machines = [
    machine("Desk"),
    machine("zoro-vps", {
      disconnected: true,
      availability: "offline",
      localTailscaleUnavailableReason: "not-running",
    }),
  ];
  state.snapshots = new Map([["desk", snapshot(0.14, 42)]]);
  using store = atoms();
  await using screen = await render(store.wrap(<MachinesPage />), { router: "/machines" });

  const stateCell = screen
    .getByRole("row", { name: /zoro-vps/ })
    .getByRole("cell")
    .nth(1);
  await expect.element(stateCell.getByText("Tailscale stopped")).toBeVisible();
  await expect.element(stateCell.getByText("On this device")).toBeVisible();
});
