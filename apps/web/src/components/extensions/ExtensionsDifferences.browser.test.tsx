import {
  EnvironmentId,
  ProviderInstanceId,
  type ProviderMcpServer,
  type ProviderPlugin,
  type ProviderPluginsListResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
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

const LOCAL = "mac";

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
  /** One entry per read that reached a machine, as `kind:machine:query`. */
  requested: [] as string[],
  atoms: new Map<string, unknown>(),
  /** While true, a read of another machine waits in `pending` until the test settles it. */
  gated: false,
  pending: [] as Array<() => void>,
  /** Reads of other machines running right now, and the most there have been at once. */
  peerReadsInFlight: 0,
  peerReadsMax: 0,
}));

vi.mock("../sidebar/useSidebarMachines", () => ({ useSidebarMachines: () => state.machines }));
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
  const answer = (kind: "mcp" | "plugins", environmentId: string, query: string) => {
    const key = `${kind}:${environmentId}:${query}`;
    const known = state.atoms.get(key);
    if (known) return known as never;
    const inventory = state[kind].get(environmentId);
    const isPeer = environmentId !== LOCAL;
    const atom = Atom.make(
      Effect.gen(function* () {
        state.requested.push(key);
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
          available: [],
          availableTotal: 0,
          marketplaces: [],
          warnings: [],
        } satisfies ProviderPluginsListResult;
      }),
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
}) {
  await page.viewport(1024, 768);
  localStorage.clear();
  state.requested = [];
  state.atoms = new Map();
  state.mcp = new Map();
  state.plugins = new Map();
  state.gated = input.gated ?? false;
  state.pending = [];
  state.peerReadsInFlight = 0;
  state.peerReadsMax = 0;
  const labels = Object.keys(input.machines);
  for (const label of labels) state[input.kind].set(label.toLowerCase(), input.machines[label]!);
  state.machines = labels.map((label) => ({
    environmentId: EnvironmentId.make(label.toLowerCase()),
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
