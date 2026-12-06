import {
  EnvironmentId,
  ProviderInstanceId,
  type ProviderMcpServer,
  type ProviderPlugin,
  type ProviderPluginsListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { outOfView } from "../../../test/inView";
import { render } from "../../../test/render";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { McpServersPanel } from "../mcp/McpServersPage";
import { PluginsPanel } from "../plugins/PluginsPage";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";

type Inventory = ReadonlyArray<ProviderMcpServer> | ReadonlyArray<ProviderPlugin> | "fails";

const state = vi.hoisted(() => ({
  machines: [] as readonly SidebarMachine[],
  entries: [] as ReadonlyArray<{
    environmentId: EnvironmentId;
    entries: ReadonlyArray<ProviderInstanceEntry>;
  }>,
  /** What each machine answers, by environment id; a missing machine never answers. */
  mcp: new Map<string, Inventory>(),
  plugins: new Map<string, Inventory>(),
  requested: [] as string[],
  atoms: new Map<string, unknown>(),
}));

vi.mock("../sidebar/useSidebarMachines", () => ({ useSidebarMachines: () => state.machines }));
vi.mock("../../hooks/useEnvironmentProviderEntries", () => ({
  useEnvironmentProviderEntries: () => state.entries,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  // One atom per request, as the real family keeps, so a render does not start a new read.
  const answer = (kind: "mcp" | "plugins", environmentId: string, query: string) => {
    const key = `${kind}:${environmentId}:${query}`;
    const known = state.atoms.get(key);
    if (known) return known as never;
    state.requested.push(key);
    const inventory = state[kind].get(environmentId);
    const atom = Atom.make(
      inventory === "fails"
        ? AsyncResult.fail(new Error("The machine did not answer."))
        : kind === "mcp"
          ? AsyncResult.success({ servers: inventory ?? [] })
          : AsyncResult.success({
              installed: (inventory ?? []) as ReadonlyArray<ProviderPlugin>,
              available: [],
              availableTotal: 0,
              marketplaces: [],
              warnings: [],
            } satisfies ProviderPluginsListResult),
    );
    state.atoms.set(key, atom);
    return atom as never;
  };
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerMcpServers: ((args: { environmentId: string }) =>
        answer("mcp", args.environmentId, "")) as never,
      providerPlugins: ((args: { environmentId: string; input: { query: string } }) =>
        answer("plugins", args.environmentId, args.input.query)) as never,
    },
  };
});

const MACHINES = ["Mac", "PC"];
const claude = ProviderInstanceId.make("claudeAgent");

const server = (name: string): ProviderMcpServer => ({
  name,
  transport: "http",
  target: `https://${name}.example/mcp`,
  status: "connected",
  origin: "config",
  canSignIn: false,
  canSignOut: false,
  removable: true,
});
const plugin = (name: string): ProviderPlugin => ({
  id: `${name}@market` as ProviderPlugin["id"],
  name,
  marketplace: "market",
  version: "1.0.0",
  installed: true,
  enabled: true,
  removable: true,
});

const entry = {
  instanceId: claude,
  driverKind: "claudeAgent",
  displayName: "Claude",
  enabled: true,
  installed: true,
  status: "ready",
  isDefault: true,
  isAvailable: true,
  snapshot: { skills: [], supportsPlugins: true, supportsMcpServers: true },
  models: [],
} as unknown as ProviderInstanceEntry;

/** A fresh profile: nothing stored, so only the pages' own defaults decide what shows. */
async function freshProfile(input: {
  readonly mac: Inventory;
  readonly pc: Inventory;
  kind: "mcp" | "plugins";
}) {
  await page.viewport(1024, 768);
  localStorage.clear();
  state.requested = [];
  state.atoms = new Map();
  state.mcp = new Map();
  state.plugins = new Map();
  state[input.kind].set("mac", input.mac);
  state[input.kind].set("pc", input.pc);
  state.machines = MACHINES.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
    label,
    machineKind: "server",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
  }));
  state.entries = MACHINES.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
    entries: [entry],
  }));
}

function Harness(props: { readonly tab: "mcp" | "plugins" }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <div style={{ display: "flex", width: 1024, height: 768 }}>
      <aside style={{ width: 256, flexShrink: 0 }} />
      <main style={{ display: "flex", minWidth: 0, flex: 1, flexDirection: "column" }}>
        <div ref={setSlot} className="flex items-center gap-2 border-b p-2" />
        {props.tab === "mcp" ? (
          <McpServersPanel controlsSlot={slot} focus={{}} />
        ) : (
          <PluginsPanel controlsSlot={slot} />
        )}
      </main>
    </div>
  );
}

const shared = (make: (name: string) => ProviderMcpServer | ProviderPlugin) =>
  Array.from({ length: 30 }, (_, index) => make(`shared-${index + 1}`));

it("MCP leads with a server only a peer has, on first load, counted and with the 30 identical hidden", async () => {
  const common = shared(server) as ProviderMcpServer[];
  await freshProfile({ kind: "mcp", mac: common, pc: [...common, server("beta-search")] });
  await using screen = await render(<Harness tab="mcp" />);

  const toggle = page.getByRole("button", { name: "Differences only (1)" }).first();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("30 identical hidden. Same on all 2 machines."))
    .toBeVisible();
  const missing = page.getByText("Missing here: beta-search (on PC)");
  await expect.element(missing).toBeVisible();
  expect(outOfView(missing.element())).toBeNull();
  expect(screen.container.textContent).not.toContain("shared-1");
  expect(screen.container.querySelectorAll("li")).toHaveLength(0);
  // The unchanged "Add server" button's name omits its visible text; not part of this feature.
  const violations = await axeViolations(screen.container);
  expect(violations.filter(({ id }) => id !== "label-content-name-mismatch")).toEqual([]);
  // Reading peers is what starts their providers, so it happens only because comparing is on.
  expect(state.requested).toContain("mcp:pc:");

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(screen.container.querySelectorAll("li")).toHaveLength(30);
});

it("Plugins lists a plugin only a peer has, on first load, and keeps the person's opt-out", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  await freshProfile({ kind: "plugins", mac: common, pc: [...common, plugin("beta-tools")] });
  await using screen = await render(<Harness tab="plugins" />);

  const toggle = page.getByRole("button", { name: "Differences only (1)" }).first();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("30 identical hidden. Same on all 2 machines."))
    .toBeVisible();
  const missing = page.getByText("Missing here: beta-tools@market (on PC)");
  await expect.element(missing).toBeVisible();
  expect(outOfView(missing.element())).toBeNull();
  expect(screen.container.querySelectorAll("li")).toHaveLength(0);
  expect(await axeViolations(screen.container)).toEqual([]);

  // Turning Compare off persists, and the page shows no drift while it is off.
  await page.getByRole("button", { name: "Compare with other machines" }).click();
  await expect
    .element(page.getByRole("button", { name: "Differences only (1)" }))
    .not.toBeInTheDocument();
  expect(localStorage.getItem("t3code:extensions:compare-machines")).toBe("false");
});

it("Plugins names the machine it could not read instead of showing no differences", async () => {
  await freshProfile({ kind: "plugins", mac: shared(plugin) as ProviderPlugin[], pc: "fails" });
  await using screen = await render(<Harness tab="plugins" />);

  await expect.element(page.getByText("Could not read PC to compare.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Differences only (0)");
});
