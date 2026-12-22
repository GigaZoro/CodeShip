import { EnvironmentId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AtomRegistry } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({ snapshotAtom: null as never as (id: string) => never }));

// The real shell atoms over a writable snapshot, so a count is judged on what the sidebar presents.
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const { createEnvironmentThreadShellAtoms } =
    await import("@t3tools/client-runtime/state/threads");
  const { PrimaryConnectionTarget } = await import("@t3tools/client-runtime/connection");
  const Option = await import("effect/Option");
  const snapshotAtom = Atom.family((_environmentId: string) => Atom.make<unknown>(null));
  harness.snapshotAtom = snapshotAtom as never;
  return {
    environmentThreadShells: createEnvironmentThreadShellAtoms({
      catalogValueAtom: Atom.make({
        isReady: true,
        // Both machines are enabled, so the delegated-task scan sees their threads like the app's.
        entries: new Map(
          ["desk", "server"].map((id) => [
            id,
            {
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make(id),
                label: id,
                httpBaseUrl: "https://example.test",
                wsBaseUrl: "wss://example.test",
              }),
              profile: Option.none(),
              enabled: true,
            },
          ]),
        ),
      }),
      snapshotAtom: snapshotAtom as never,
      hiddenThreadTagsAtom: () => Atom.make(null),
      stalledAfterMsAtom: () => Atom.make<number | null>(null),
      connectionPhaseAtom: () => Atom.make("connected"),
      showsLastKnownStateAtom: () => Atom.make(false),
    } as never),
  };
});

const countSpy = vi.hoisted(() => vi.fn());
vi.mock("./machineTable", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./machineTable")>();
  return {
    ...actual,
    countMachineThreads: (...args: Parameters<typeof actual.countMachineThreads>) => {
      countSpy(...args);
      return actual.countMachineThreads(...args);
    },
  };
});

import { machineThreadCountsAtom } from "./machineThreadCounts";

const desk = EnvironmentId.make("desk");
const server = EnvironmentId.make("server");
const key = `${desk}\n${server}`;
const NOW = DateTime.makeUnsafe("2026-12-06T10:00:00.000Z");

/** Only what the shell atoms and the counts read; the snapshot is cast like the other shell fixtures. */
function shell(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "project",
    title: id,
    interactionMode: "default",
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    forkedFrom: null,
    itemCount: 0,
    visibleItemCount: 0,
    ...overrides,
  } as unknown as OrchestrationV2ThreadShell;
}

function withSnapshot(
  environmentId: EnvironmentId,
  registry: AtomRegistry.AtomRegistry,
  threads: OrchestrationV2ThreadShell[],
) {
  registry.set(harness.snapshotAtom(environmentId) as never, { threads });
}

beforeEach(() => countSpy.mockClear());

describe("machineThreadCountsAtom", () => {
  it("does not recount a machine whose threads did not change", () => {
    const registry = AtomRegistry.make();
    withSnapshot(desk, registry, [shell("desk-1")]);
    withSnapshot(server, registry, [shell("server-1")]);
    const unmount = registry.mount(machineThreadCountsAtom(key));
    const countsOf = (threadId: string) =>
      countSpy.mock.calls.filter(([threads]) =>
        (threads as { id: string }[]).some((thread) => thread.id === threadId),
      ).length;
    const serverBefore = countsOf("server-1");
    expect(serverBefore).toBeGreaterThan(0);

    withSnapshot(desk, registry, [shell("desk-1"), shell("desk-2")]);
    registry.get(machineThreadCountsAtom(key));

    expect(countsOf("desk-2")).toBeGreaterThan(0);
    expect(countsOf("server-1")).toBe(serverBefore);
    unmount();
    registry.dispose();
  });

  it("counts a subagent's question once, through its parent's row", () => {
    const registry = AtomRegistry.make();
    const parent = shell("parent", { status: "running", activeRunId: "run" });
    const child = shell("child", {
      creationSource: "mcp",
      status: "running",
      activityRunStatus: "running",
      lineage: {
        rootThreadId: "parent",
        parentThreadId: "parent",
        relationshipToParent: "subagent",
      },
      pendingRuntimeRequest: {
        id: "secret-card",
        kind: "user_input",
        createdAt: NOW,
        blocking: true,
        userOnly: true,
      },
    });
    withSnapshot(desk, registry, [parent, child]);
    withSnapshot(server, registry, []);
    const counts = registry.get(machineThreadCountsAtom(key));
    // The sidebar lists only the parent, which shows the child's question; one row, one count.
    expect(counts.get(desk)).toEqual({ working: 0, needsYou: 1 });
    expect(counts.get(server)).toEqual({ working: 0, needsYou: 0 });
    registry.dispose();
  });
});
