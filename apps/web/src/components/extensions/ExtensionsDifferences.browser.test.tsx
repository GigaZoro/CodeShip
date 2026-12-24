import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderMcpError,
  ProviderPluginError,
  type ProviderMcpServer,
  type ProviderPlugin,
  type ProviderPluginsListResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";
import { revalidateOnMount } from "@t3tools/client-runtime/state/runtime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { outOfView } from "../../../test/inView";
import { render } from "../../../test/render";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { McpServersPanel } from "../mcp/McpServersPage";
import { PluginsPanel } from "../plugins/PluginsPage";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";

type Inventory = ReadonlyArray<ProviderMcpServer> | ReadonlyArray<ProviderPlugin> | "fails";

const LOCAL = "mac";
const STALE_AFTER_MS = 60_000;

class MachineUnreachable extends Schema.TaggedError<MachineUnreachable>()(
  "MachineUnreachable",
  {},
) {}

const state = vi.hoisted(() => ({
  machines: [] as readonly SidebarMachine[],
  entries: [] as ReadonlyArray<{
    environmentId: EnvironmentId;
    entries: ReadonlyArray<ProviderInstanceEntry>;
  }>,
  /** What each machine answers, by environment id; a missing machine never answers. */
  mcp: new Map<string, Inventory>(),
  plugins: new Map<string, Inventory>(),
  available: [] as ProviderPlugin[],
  /** One entry per read that reached a machine, as `kind:machine:query`. */
  requested: [] as string[],
  atoms: new Map<string, unknown>(),
  /** While true, a read of another machine waits in `pending` until the test settles it. */
  gated: false,
  pending: [] as Array<() => void>,
  /** Reads of other machines running right now, and the most there have been at once. */
  peerReadsInFlight: 0,
  peerReadsMax: 0,
  /** What this machine's own whole-inventory read does: answer, wait forever, or fail. */
  localInventory: "answers" as "answers" | "waits" | "fails",
  /** While set, this machine's own listed read waits for it. */
  localList: null as Promise<void> | null,
  listeners: new Set<() => void>(),
}));

vi.mock("../sidebar/useSidebarMachines", () => ({
  useSidebarMachines: () =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.machines,
    ),
}));
vi.mock("../../hooks/useEnvironmentProviderEntries", () => ({
  useEnvironmentProviderEntries: () => state.entries,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  // The server's search: every term must appear in the id, name, display name, description or marketplace.
  const matches = (plugin: ProviderPlugin, query: string) => {
    const haystack = [
      plugin.id,
      plugin.name,
      plugin.displayName ?? "",
      plugin.description ?? "",
      plugin.marketplace,
    ]
      .join("\n")
      .toLowerCase();
    return query
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0)
      .every((term) => haystack.includes(term));
  };
  // One atom per request, as the real family keeps, so a render does not start a new read.
  const answer = (kind: "mcp" | "plugins", environmentId: string, query: string, limit: number) => {
    const key = `${kind}:${environmentId}:${query}`;
    const atomKey = `${key}:${limit}`;
    const known = state.atoms.get(atomKey);
    if (known) return known as never;
    const isPeer = environmentId !== LOCAL;
    // The page reads its own whole inventory with `limit: 1`, apart from the list it shows.
    const isLocalInventory = !isPeer && kind === "plugins" && limit === 1;
    const base = Atom.make(
      Effect.gen(function* () {
        state.requested.push(key);
        if (isLocalInventory && state.localInventory === "waits") return yield* Effect.never;
        if (isLocalInventory && state.localInventory === "fails") {
          return yield* new MachineUnreachable();
        }
        const localList = state.localList;
        if (!isPeer && !isLocalInventory && localList !== null) {
          yield* Effect.promise(() => localList);
        }
        // Read after the wait, as a server answers with what it holds then.
        const inventory = state[kind].get(environmentId);
        if (isPeer) {
          state.peerReadsInFlight += 1;
          state.peerReadsMax = Math.max(state.peerReadsMax, state.peerReadsInFlight);
        }
        yield* (
          isPeer && state.gated
            ? Effect.callback<void>((resume) => {
                const settle = () => resume(Effect.void);
                state.pending.push(settle);
                return Effect.sync(() => {
                  state.pending = state.pending.filter((entry) => entry !== settle);
                });
              })
            : Effect.void
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (isPeer) state.peerReadsInFlight -= 1;
            }),
          ),
        );
        if (inventory === "fails") return yield* new MachineUnreachable();
        if (kind === "mcp") return { servers: inventory ?? [] };
        return {
          installed: ((inventory ?? []) as ReadonlyArray<ProviderPlugin>).filter((plugin) =>
            matches(plugin, query),
          ),
          available: isPeer ? [] : state.available,
          availableTotal: isPeer ? 0 : state.available.length,
          marketplaces: [],
          warnings: [],
        } satisfies ProviderPluginsListResult;
      }),
    );
    // Like the real family: the answer outlives its readers, and a stale one refreshes on mount.
    const atom = base.pipe(Atom.keepAlive, revalidateOnMount(STALE_AFTER_MS));
    state.atoms.set(atomKey, atom);
    return atom as never;
  };
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerMcpServers: ((args: { environmentId: string }) =>
        answer("mcp", args.environmentId, "", 0)) as never,
      providerPlugins: ((args: {
        environmentId: string;
        input: { query: string; limit?: number };
      }) =>
        answer("plugins", args.environmentId, args.input.query, args.input.limit ?? 0)) as never,
    },
  };
});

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

/**
 * A fresh profile: nothing stored, so only the pages' own defaults decide what shows. The first
 * machine is the one being viewed; the rest are its peers.
 */
async function freshProfile(input: {
  readonly kind: "mcp" | "plugins";
  readonly machines: Readonly<Record<string, Inventory>>;
  /** Peer reads wait for `settlePeerReads` instead of answering at once. */
  readonly gated?: boolean;
  /** What this machine's own whole-inventory read does; it answers by default. */
  readonly localInventory?: typeof state.localInventory;
}) {
  await page.viewport(1024, 768);
  localStorage.clear();
  state.requested = [];
  state.available = [];
  state.atoms = new Map();
  state.gated = input.gated ?? false;
  state.localInventory = input.localInventory ?? "answers";
  state.localList = null;
  state.pending = [];
  state.peerReadsInFlight = 0;
  state.peerReadsMax = 0;
  setMachines(input);
}

/** Replaces the fleet, as a machine joining or leaving does, without touching what is running. */
function setMachines(input: {
  readonly kind: "mcp" | "plugins";
  readonly machines: Readonly<Record<string, Inventory>>;
}) {
  state.mcp = new Map();
  state.plugins = new Map();
  const labels = Object.keys(input.machines);
  for (const label of labels) state[input.kind].set(label.toLowerCase(), input.machines[label]!);
  state.machines = labels.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
    name: label,
    label,
    machineKind: "server",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
  }));
  state.entries = labels.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
    entries: [entry],
  }));
  for (const listener of state.listeners) listener();
}

/** Lets the oldest `count` waiting peer reads answer, once that many are waiting. */
async function settlePeerReads(count: number) {
  await expect.poll(() => state.pending.length).toBeGreaterThanOrEqual(count);
  for (const settle of state.pending.splice(0, count)) settle();
}

/** Lets every peer read answer, including the ones that have not started yet. */
function settleAllPeerReads() {
  state.gated = false;
  for (const settle of state.pending.splice(0)) settle();
}

const peerReads = () => state.requested.filter((key) => !key.includes(`:${LOCAL}:`));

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
  await freshProfile({
    kind: "mcp",
    machines: { Mac: common, PC: [...common, server("beta-search")] },
  });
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
  expect(await axeViolations(screen.container)).toEqual([]);
  // Reading peers is what starts their providers, so it happens only because comparing is on.
  expect(state.requested).toContain("mcp:pc:");

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(screen.container.querySelectorAll("li")).toHaveLength(30);
});

it("retries the third plugin on the selected provider after an install failure", async () => {
  const installed: ProviderPlugin[] = [];
  await freshProfile({ kind: "plugins", machines: { Mac: installed } });
  const codex = {
    ...entry,
    instanceId: ProviderInstanceId.make("codex"),
    driverKind: ProviderDriverKind.make("codex"),
    displayName: "Codex",
  };
  state.entries = [{ environmentId: EnvironmentId.make(LOCAL), entries: [entry, codex] }];
  state.available = ["first", "second", "third"].map((name) => ({
    ...plugin(name),
    installed: false,
    enabled: false,
  }));
  const command = serverEnvironment.installProviderPlugin;
  using _permission = vi.spyOn(command, "permissionAtom").mockReturnValue(Atom.make(true));
  using install = vi
    .spyOn(command, "run")
    .mockReturnValueOnce(
      Effect.fail(
        new ProviderPluginError({
          operation: "install",
          instanceId: codex.instanceId,
          reason: "providerFailed",
        }),
      ),
    )
    .mockImplementationOnce((_, { input }) => {
      installed.push(...state.available.filter((item) => item.id === input.pluginId));
      state.available = state.available.filter((item) => item.id !== input.pluginId);
      return Effect.succeed({ appsNeedingAuth: [] });
    });
  await using screen = await render(<Harness tab="plugins" />);
  const target = screen.getByRole("button", { name: "Codex" });
  await target.click();
  const third = screen.getByRole("button", { name: "Install third" });
  await third.click();
  await expect.element(target).toHaveAttribute("aria-pressed", "true");
  await expect.element(third).toBeEnabled();
  await third.click();
  await expect.element(screen.getByRole("switch", { name: "Enable third" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Install first" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Install second" })).toBeEnabled();
  const request = {
    environmentId: LOCAL,
    input: { instanceId: codex.instanceId, pluginId: "third@market" },
  };
  expect(install.mock.calls.map(([, input]) => input)).toEqual([request, request]);
});

it("Plugins lists a plugin only a peer has, on first load, and keeps the person's opt-out", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  await freshProfile({
    kind: "plugins",
    machines: { Mac: common, PC: [...common, plugin("beta-tools")] },
  });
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
  await freshProfile({
    kind: "plugins",
    machines: { Mac: shared(plugin) as ProviderPlugin[], PC: "fails" },
  });
  await using screen = await render(<Harness tab="plugins" />);

  await expect.element(page.getByText("Could not read PC to compare.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Differences only (0)");
});

it("Plugins compares the whole inventory, so a search that only a peer's description matches reports nothing missing", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  const alpha = plugin("alpha");
  await freshProfile({
    kind: "plugins",
    machines: {
      Mac: [...common, alpha],
      PC: [...common, { ...alpha, description: "A formatter for prose" }],
    },
  });
  await using screen = await render(<Harness tab="plugins" />);
  await expect.element(page.getByText("Differences only (0)")).toBeVisible();
  const peerReadsBefore = peerReads().length;

  await page.getByRole("searchbox").fill("formatter");
  // The local server search finds nothing here: only the peer's description mentions it.
  await expect
    .element(page.getByText("No installed plugins match", { exact: false }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("Missing here");
  // Typing narrows what is shown; it never reads the peers again.
  expect(peerReads()).toHaveLength(peerReadsBefore);
  expect(peerReads().every((key) => key.endsWith(":"))).toBe(true);
});

it("a first visit reads each peer once and a returning user who opted out reads none", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  await freshProfile({
    kind: "plugins",
    machines: { Mac: common, PC: [...common, plugin("beta-tools")] },
  });
  const first = await render(<Harness tab="plugins" />);
  await expect.element(page.getByText("Missing here: beta-tools@market (on PC)")).toBeVisible();
  expect(peerReads()).toEqual(["plugins:pc:"]);
  await page.getByRole("button", { name: "Compare with other machines" }).click();
  await first.unmount();
  await first[Symbol.asyncDispose]();

  state.requested = [];
  state.atoms = new Map();
  await using again = await render(<Harness tab="plugins" />);
  await expect.poll(() => again.container.querySelectorAll("li").length).toBe(30);
  expect(again.container.textContent).not.toContain("Missing here");
  expect(peerReads()).toEqual([]);
});

it("MCP reads at most 4 peers at once and says how far the comparison has got", async () => {
  const common = shared(server) as ProviderMcpServer[];
  const peers = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [`Peer ${index + 1}`, common]),
  );
  await freshProfile({ kind: "mcp", gated: true, machines: { Mac: common, ...peers } });
  await using screen = await render(<Harness tab="mcp" />);

  const progress = page.getByRole("status");
  await expect.element(progress).toHaveTextContent("Compared with 0 of 10 machines…");
  await settlePeerReads(4);
  await expect.element(progress).toHaveTextContent("Compared with 4 of 10 machines…");
  // The next peers start as earlier ones settle, and no claim is made while some are unread.
  await expect.poll(() => state.pending.length).toBe(4);
  expect(screen.container.textContent).not.toContain("Same on all");
  settleAllPeerReads();
  await expect.element(progress).toBeEmptyDOMElement();
  expect(peerReads()).toHaveLength(10);
  expect(state.peerReadsMax).toBe(4);
});

it("Plugins keeps its Differences control while the other machines are still being read", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  const peers = Object.fromEntries(
    Array.from({ length: 6 }, (_, index) => [`Peer ${index + 1}`, [...common, plugin("extra")]]),
  );
  await freshProfile({ kind: "plugins", gated: true, machines: { Mac: common, ...peers } });
  await using screen = await render(<Harness tab="plugins" />);

  await settlePeerReads(4);
  const progress = page.getByRole("status");
  await expect.element(progress).toHaveTextContent("Compared with 4 of 6 machines…");
  await expect.element(page.getByRole("button", { name: "Differences only (1)" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Same on all");
  expect(state.peerReadsMax).toBeLessThanOrEqual(4);
  settleAllPeerReads();
  await expect.element(progress).toBeEmptyDOMElement();
  await expect
    .element(page.getByText("30 identical hidden. Same on all 7 machines."))
    .toBeVisible();
});

const peersNamed = (from: number, to: number, inventory: Inventory) =>
  Object.fromEntries(
    Array.from({ length: to - from + 1 }, (_, index) => [`Peer ${from + index}`, inventory]),
  );

it("MCP starts the next peer as soon as a read fails, never more than 4 at once", async () => {
  const common = shared(server) as ProviderMcpServer[];
  await freshProfile({
    kind: "mcp",
    gated: true,
    machines: { Mac: common, ...peersNamed(1, 4, "fails"), ...peersNamed(5, 6, common) },
  });
  await using _screen = await render(<Harness tab="mcp" />);

  await settlePeerReads(4);
  // The four failures free their slots, so the fifth and sixth start.
  await expect.poll(() => state.pending.length).toBe(2);
  expect(state.peerReadsMax).toBe(4);
  settleAllPeerReads();
  await expect.element(page.getByRole("status")).toBeEmptyDOMElement();
  expect(state.peerReadsMax).toBe(4);
});

it("MCP keeps a stale cached peer's refresh inside the 4 reads at once", async () => {
  const common = shared(server) as ProviderMcpServer[];
  await freshProfile({
    kind: "mcp",
    machines: { Mac: common, ...peersNamed(1, 10, common) },
  });
  const first = await render(<Harness tab="mcp" />);
  await expect.poll(() => peerReads()).toHaveLength(10);
  await expect.element(page.getByRole("status")).toBeEmptyDOMElement();
  await first.unmount();
  await first[Symbol.asyncDispose]();

  // A minute later every peer's cached answer is stale and refreshes in the background.
  const realNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 2 * STALE_AFTER_MS);
  try {
    state.gated = true;
    state.peerReadsMax = 0;
    await using _again = await render(<Harness tab="mcp" />);
    await expect.poll(() => state.pending.length).toBe(4);
    await settlePeerReads(1);
    await expect.poll(() => state.pending.length).toBe(4);
    expect(state.peerReadsMax).toBe(4);
    settleAllPeerReads();
    await expect.element(page.getByRole("status")).toBeEmptyDOMElement();
    expect(state.peerReadsMax).toBe(4);
  } finally {
    clock.mockRestore();
  }
});

it("MCP counts reads still running from the old peer list when the peers change", async () => {
  const common = shared(server) as ProviderMcpServer[];
  await freshProfile({
    kind: "mcp",
    gated: true,
    machines: { Mac: common, ...peersNamed(1, 10, common) },
  });
  await using _screen = await render(<Harness tab="mcp" />);
  await expect.poll(() => state.pending.length).toBe(4);

  setMachines({ kind: "mcp", machines: { Mac: common, ...peersNamed(11, 20, common) } });
  // The four old reads still run, so no new peer starts until one of them settles.
  await settlePeerReads(1);
  await expect.poll(() => state.pending.length).toBe(4);
  expect(state.peerReadsMax).toBe(4);
  settleAllPeerReads();
  await expect.element(page.getByRole("status")).toBeEmptyDOMElement();
  expect(state.peerReadsMax).toBe(4);
});

it("Plugins claims no difference while this machine's own inventory is still being read", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  await freshProfile({
    kind: "plugins",
    localInventory: "waits",
    machines: { Mac: common, PC: [...common, plugin("beta-tools")] },
  });
  await using screen = await render(<Harness tab="plugins" />);

  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent("Compared with 0 of 1 machines…");
  expect(peerReads()).toEqual(["plugins:pc:"]);
  expect(screen.container.textContent).not.toContain("Missing here");
  expect(screen.container.textContent).not.toContain("Differences only");
});

it("Plugins says it could not read this machine, and claims no difference, when its inventory fails", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  await freshProfile({
    kind: "plugins",
    localInventory: "fails",
    machines: { Mac: common, PC: [...common, plugin("beta-tools")] },
  });
  await using screen = await render(<Harness tab="plugins" />);

  await expect.element(page.getByText("Could not read this machine to compare.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Missing here");
  expect(screen.container.textContent).not.toContain("Differences only");
  await expect.element(page.getByRole("status")).toBeEmptyDOMElement();
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("Plugins matches a peer-only plugin against every peer's copy, whichever peer is listed last", async () => {
  const common = shared(plugin) as ProviderPlugin[];
  const beta = plugin("beta-tools");
  const gamma = plugin("gamma-tools");
  const delta = plugin("delta-tools");
  const described = (item: ProviderPlugin) => ({ ...item, description: "Fast linting" });
  // The two peers are each other's mirror: one has the description on beta, the other on gamma, so
  // whichever peer is read last has a copy the search misses for one of them.
  await freshProfile({
    kind: "plugins",
    machines: {
      Mac: common,
      Laptop: [...common, described(beta), gamma, delta],
      PC: [...common, beta, described(gamma), delta],
    },
  });
  await using screen = await render(<Harness tab="plugins" />);
  await expect.element(page.getByText("Missing here:", { exact: false })).toBeVisible();

  await page.getByRole("searchbox").fill("linting");
  // Delta matches nowhere, so its line going away is what shows the search has been applied.
  await expect.poll(() => screen.container.textContent).not.toContain("delta-tools");
  expect(screen.container.textContent).toMatch(/beta-tools@market \(on (Laptop, PC|PC, Laptop)\)/);
  expect(screen.container.textContent).toMatch(/gamma-tools@market \(on (Laptop, PC|PC, Laptop)\)/);
});

it("MCP finds a server only a peer has by its target, as it does for this machine's own servers", async () => {
  const common = shared(server) as ProviderMcpServer[];
  await freshProfile({
    kind: "mcp",
    machines: {
      Mac: common,
      PC: [...common, { ...server("beta-search"), target: "https://search.internal/mcp" }],
    },
  });
  await using _screen = await render(<Harness tab="mcp" />);
  await expect.element(page.getByText("Missing here: beta-search (on PC)")).toBeVisible();

  await page.getByRole("searchbox").fill("search.internal");
  await expect.element(page.getByText("Missing here: beta-search (on PC)")).toBeVisible();
});

const allow = (command: { readonly permissionAtom: (id: EnvironmentId) => Atom.Atom<boolean> }) =>
  vi.spyOn(command, "permissionAtom").mockReturnValue(Atom.make(true));

const available = (name: string): ProviderPlugin => ({
  ...plugin(name),
  installed: false,
  enabled: false,
});

it("a second press while a plugin installs or uninstalls never reaches another plugin", async () => {
  await freshProfile({ kind: "plugins", machines: { Mac: [plugin("kept"), plugin("other")] } });
  state.available = [available("first"), available("second")];
  using _permission = allow(serverEnvironment.installProviderPlugin);
  using install = vi
    .spyOn(serverEnvironment.installProviderPlugin, "run")
    .mockImplementation(() => Effect.never);
  using uninstall = vi
    .spyOn(serverEnvironment.uninstallProviderPlugin, "run")
    .mockImplementation(() => Effect.never);
  using setEnabled = vi
    .spyOn(serverEnvironment.setProviderPluginEnabled, "run")
    .mockImplementation(() => Effect.never);
  await using screen = await render(<Harness tab="plugins" />);

  for (const [name, run, pluginId] of [
    ["Install first", install, "first@market"],
    ["Uninstall kept", uninstall, "kept@market"],
  ] as const) {
    const button = screen.getByRole("button", { name });
    await expect.element(button).toBeVisible();
    (button.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    await expect.element(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(run.mock.calls.map(([, call]) => call.input.pluginId)).toEqual([pluginId]);
  }
  expect(setEnabled).not.toHaveBeenCalled();
});

it("an installed plugin's old row offers nothing until the list that has it arrives", async () => {
  const installed: ProviderPlugin[] = [];
  await freshProfile({ kind: "plugins", machines: { Mac: installed } });
  state.available = [available("first"), available("second")];
  const list = Promise.withResolvers<void>();
  using _permission = allow(serverEnvironment.installProviderPlugin);
  using install = vi
    .spyOn(serverEnvironment.installProviderPlugin, "run")
    .mockImplementation(() => {
      installed.push(plugin("first"));
      state.available = [available("second")];
      state.localList = list.promise;
      return Effect.succeed({ appsNeedingAuth: [] });
    });
  await using screen = await render(<Harness tab="plugins" />);
  const button = screen.getByRole("button", { name: "Install first" });
  await expect.element(button).toBeVisible();
  state.requested = [];
  await button.click();
  await expect.poll(() => state.requested).toContain(`plugins:${LOCAL}:`);
  await expect.element(button).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  expect(install).toHaveBeenCalledTimes(1);

  list.resolve();
  const uninstall = screen.getByRole("button", { name: "Uninstall first" });
  await expect.element(uninstall).toBeVisible();
  await expect.element(uninstall).not.toHaveAttribute("aria-disabled", "true");
});

it("Escape clears the plugin search instead of leaving the page", async () => {
  await freshProfile({ kind: "plugins", machines: { Mac: [plugin("kept")] } });
  await using _screen = await render(<Harness tab="plugins" />);
  const pageEscape = vi.fn<(consumed: boolean) => void>();
  const listener = (event: KeyboardEvent) => {
    if (event.key === "Escape") pageEscape(event.defaultPrevented);
  };
  window.addEventListener("keydown", listener);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", listener) };
  const search = page.getByRole("searchbox");
  await search.fill("kept");
  // An input method's own Escape cancels the word being composed. Chromium marks it as
  // composing; Safari ends the composition first and leaves only key code 229.
  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    search.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...composing,
      }),
    );
  }
  expect(pageEscape).not.toHaveBeenCalled();
  await expect.element(search).toHaveValue("kept");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await userEvent.keyboard("{Escape}");
  expect(pageEscape.mock.calls).toEqual([[true], [false]]);
});

it("a failed marketplace keeps the field, its focus, and says why there", async () => {
  await freshProfile({ kind: "plugins", machines: { Mac: [] } });
  const answer = Promise.withResolvers<void>();
  using _permission = allow(serverEnvironment.installProviderPlugin);
  using _add = vi
    .spyOn(serverEnvironment.addProviderPluginMarketplace, "run")
    .mockImplementation(() =>
      Effect.promise(() => answer.promise).pipe(
        Effect.andThen(
          Effect.fail(
            new ProviderPluginError({
              operation: "addMarketplace",
              instanceId: claude,
              reason: "providerFailed",
            }),
          ),
        ),
      ),
    );
  await using _screen = await render(<Harness tab="plugins" />);
  await page.getByRole("button", { name: "Add marketplace" }).click();
  const source = page.getByRole("textbox", { name: "Source" });
  await source.fill("owner/repo");
  await userEvent.keyboard("{Enter}");
  await expect.element(source).toHaveAttribute("readonly");
  await expect.element(source).toHaveFocus();

  answer.resolve();
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  await expect.element(source).toHaveFocus();
  await expect.element(source).toHaveValue("owner/repo");
  await expect
    .element(source)
    .toHaveAccessibleDescription(expect.stringContaining(alert.element().textContent ?? "-"));
});

it("a second press while a server signs out never reaches another server", async () => {
  const signedIn = { ...server("docs"), canSignOut: true, canEdit: true, canToggle: true };
  await freshProfile({ kind: "mcp", machines: { Mac: [signedIn, server("other")] } });
  using _permission = allow(serverEnvironment.addProviderMcpServer);
  using signOut = vi
    .spyOn(serverEnvironment.signOutProviderMcpServer, "run")
    .mockImplementation(() => Effect.never);
  await using screen = await render(<Harness tab="mcp" />);
  const button = screen.getByRole("button", { name: "Sign out of docs" });
  await expect.element(button).toBeVisible();
  (button.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button).toHaveAttribute("aria-disabled", "true");
  await expect.element(button).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(signOut).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("a removed server's row offers nothing until the list without it arrives", async () => {
  await freshProfile({ kind: "mcp", machines: { Mac: [server("docs"), server("other")] } });
  const list = Promise.withResolvers<void>();
  using _permission = allow(serverEnvironment.addProviderMcpServer);
  using _remove = vi
    .spyOn(serverEnvironment.removeProviderMcpServer, "run")
    .mockImplementation(() => {
      state.mcp.set(LOCAL, [server("other")]);
      state.localList = list.promise;
      return Effect.void;
    });
  await using screen = await render(<Harness tab="mcp" />);
  const row = screen.getByRole("button", { name: "Remove docs" });
  await row.click();
  state.requested = [];
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect.poll(() => state.requested).toContain(`mcp:${LOCAL}:`);
  await expect.element(row).toHaveAttribute("aria-disabled", "true");
  list.resolve();
  await expect.element(row).not.toBeInTheDocument();
});

it("the server form sends the keyboard to the first field to correct and keeps it while saving", async () => {
  await freshProfile({ kind: "mcp", machines: { Mac: [] } });
  const answer = Promise.withResolvers<void>();
  using _permission = allow(serverEnvironment.addProviderMcpServer);
  using add = vi.spyOn(serverEnvironment.addProviderMcpServer, "run").mockImplementation(() =>
    Effect.promise(() => answer.promise).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderMcpError({
            operation: "add",
            instanceId: claude,
            reason: "providerFailed",
          }),
        ),
      ),
    ),
  );
  await using _screen = await render(<Harness tab="mcp" />);
  await page.getByRole("button", { name: "Add server to Claude" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill("docs");
  const submit = dialog.getByRole("button", { name: "Add server" });
  await submit.click();
  const url = dialog.getByRole("textbox", { name: "URL" });
  await expect.element(url).toHaveFocus();
  expect(add).not.toHaveBeenCalled();

  await url.fill("https://docs.example/mcp");
  await userEvent.keyboard("{Enter}");
  await expect.element(url).toHaveAttribute("readonly");
  await expect.element(url).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(add).toHaveBeenCalledTimes(1);
  answer.resolve();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  await expect.element(url).toHaveFocus();
  await expect.element(url).not.toHaveAttribute("readonly");
});
