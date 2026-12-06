import { EnvironmentId, ProviderInstanceId, type ServerProviderSkill } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { outOfView } from "../../../test/inView";
import { render } from "../../../test/render";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";
import { SkillsPanel } from "./SkillsPage";

const state = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  listeners: new Set<() => void>(),
  machines: [] as readonly SidebarMachine[],
  entries: [] as ReadonlyArray<{
    environmentId: EnvironmentId;
    entries: ReadonlyArray<ProviderInstanceEntry>;
  }>,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => void state.listeners.delete(listener);
  };
  return {
    ...actual,
    useSearch: () => useSyncExternalStore(subscribe, () => state.search),
    // The page asks for the next address as a function of the current one.
    useNavigate: () => (options: { search: (previous: Record<string, unknown>) => unknown }) => {
      state.search = options.search(state.search) as Record<string, unknown>;
      for (const listener of state.listeners) listener();
    },
  };
});
vi.mock("../sidebar/useSidebarMachines", () => ({ useSidebarMachines: () => state.machines }));
vi.mock("../../hooks/useEnvironmentProviderEntries", () => ({
  useEnvironmentProviderEntries: () => state.entries,
}));

const MACHINES = ["Mac", "PC", "Laptop", "Server"];
const INSTANCE = ProviderInstanceId.make("claudeAgent");
const skill = (name: string): ServerProviderSkill => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  scope: "user",
  enabled: true,
});

function entry(skills: ReadonlyArray<ServerProviderSkill>): ProviderInstanceEntry {
  return {
    instanceId: INSTANCE,
    driverKind: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    installed: true,
    status: "ready",
    isDefault: true,
    isAvailable: true,
    snapshot: { skills, supportsSkillToggle: false },
    models: [],
  } as unknown as ProviderInstanceEntry;
}

/** Four machines sharing 30 skills; "alpha" is missing on one and "beta" is on one only. */
function seed(options: { readonly emptyAgentOn?: string } = {}) {
  const shared = Array.from({ length: 30 }, (_, index) => skill(`shared-${index + 1}`));
  const extra: Record<string, ServerProviderSkill[]> = {
    Mac: [skill("alpha")],
    PC: [skill("alpha")],
    Laptop: [skill("alpha")],
    Server: [skill("beta")],
  };
  state.search = {};
  state.machines = MACHINES.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
    name: label,
    label,
    machineKind: "server",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
  }));
  state.entries = MACHINES.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
    entries: [entry(label === options.emptyAgentOn ? [] : [...shared, ...(extra[label] ?? [])])],
  }));
}

function Harness() {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    // 1024px wide with the sidebar's share taken off, as the page sits in the app.
    <div style={{ display: "flex", width: 1024, height: 768 }}>
      <aside style={{ width: 256, flexShrink: 0 }} />
      <main style={{ display: "flex", minWidth: 0, flex: 1, flexDirection: "column" }}>
        <div ref={setSlot} className="flex items-center gap-2 border-b p-2" />
        <SkillsPanel controlsSlot={slot} />
      </main>
    </div>
  );
}

it("leads with the skills that differ between four machines, in view without scrolling", async () => {
  await page.viewport(1024, 768);
  seed();
  await using screen = await render(<Harness />);

  // The line below repeats the action once the list is wide again; the header's comes first.
  const toggle = page.getByRole("button", { name: "Differences only (2)" }).first();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("30 identical hidden. Same on all 4 machines."))
    .toBeVisible();

  // alpha on three machines and beta on one: four drifted rows, none of the 30 shared ones.
  expect(screen.container.querySelectorAll("li")).toHaveLength(4);
  expect(screen.container.textContent).not.toContain("shared-1");
  // Both axes and every scrolling ancestor count: a row inside the scroll area's fold is hidden.
  for (const row of screen.container.querySelectorAll("li")) {
    expect(outOfView(row), row.textContent ?? "").toBeNull();
  }
  expect(await axeViolations(screen.container)).toEqual([]);

  // The line keeps its place, so showing every skill moves nothing above the list.
  const line = page.getByText("30 identical hidden. Same on all 4 machines.").element();
  const lineTop = line.getBoundingClientRect().top;
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByText("Showing identical items too.")).toBeVisible();
  expect(page.getByText("Showing identical items too.").element().getBoundingClientRect().top).toBe(
    lineTop,
  );
  expect(screen.container.textContent).toContain("shared-1");
  expect(screen.container.querySelectorAll("li").length).toBeGreaterThan(100);
});

it("counts a skill only another machine has, and one that an empty agent lacks", async () => {
  await page.viewport(1024, 768);
  seed({ emptyAgentOn: "Server" });
  await using _screen = await render(<Harness />);

  // Server answered with no skills: all 31 skills the other three have are missing there.
  const toggle = page.getByRole("button", { name: "Differences only (31)" }).first();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});
