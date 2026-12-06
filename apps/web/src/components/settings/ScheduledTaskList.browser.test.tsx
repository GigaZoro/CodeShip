import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ScheduledTaskList } from "./ScheduledTaskList";

const laptop = EnvironmentId.make("laptop");
const desktop = EnvironmentId.make("desktop");
const base: ScheduledTask = {
  id: ScheduledTaskId.make("base"),
  title: "Base",
  prompt: "Do it",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};
const shared = {
  revision: { at: "2026-11-01T00:00:00.000Z", environmentId: laptop },
  project: { type: "none" },
  excludedEnvironmentIds: [],
};
const task = (id: string, title: string, patch: Partial<ScheduledTask> = {}): ScheduledTask =>
  ({ ...base, id: ScheduledTaskId.make(id), title, ...patch }) as ScheduledTask;

const lists = vi.hoisted(() => new Map<string, unknown>());
const allowed = vi.hoisted(() => ({ atom: null as unknown }));

function environmentEntry(environmentId: EnvironmentId, label: string) {
  return {
    environmentId,
    label,
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: "connected" },
    serverConfig: {
      environment: {
        platform: "linux",
        capabilities: { scheduledTaskRunHistory: true, scheduledTaskGroups: true },
      },
    },
  };
}
const environmentList = [environmentEntry(laptop, "Laptop"), environmentEntry(desktop, "Desktop")];

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: {
      kind: "all",
      label: "All",
      members: [],
      environmentIds: environmentList.map((entry) => entry.environmentId),
    },
    environments: environmentList,
    connectedEnvironments: environmentList,
    environment: environmentList[0],
    groups: [],
    target: null,
    targets: [],
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: environmentList })) as never,
  useEnvironment: ((id: EnvironmentId) =>
    environmentList.find((entry) => entry.environmentId === id) ?? null) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) => {
        const existing = lists.get(environmentId);
        if (existing) return existing;
        const created = Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial());
        lists.set(environmentId, created);
        return created;
      }) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        permissionAtom: (() => allowed.atom) as never,
      },
    },
  };
});

function seed(registry: AtomRegistry.AtomRegistry, id: EnvironmentId, tasks: ScheduledTask[]) {
  lists.set(
    id,
    lists.get(id) ?? Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial()),
  );
  registry.set(lists.get(id) as never, AsyncResult.success({ tasks, timeZone: "UTC" }));
}

function renderList(registry: AtomRegistry.AtomRegistry) {
  return render(
    <RegistryContext.Provider value={registry}>
      <ScheduledTaskList
        environmentId={undefined}
        taskId={undefined}
        actions={{ onEdit: vi.fn(), onDuplicate: undefined, onMove: vi.fn(), moveTargetIds: [] }}
        onCreate={undefined}
        savedFolders={[]}
        failingOnly={false}
        setFailingOnly={vi.fn()}
      />
    </RegistryContext.Provider>,
  );
}

function setup() {
  lists.clear();
  allowed.atom = Atom.make(true);
  const registry = AtomRegistry.make();
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

describe("ScheduledTaskList", () => {
  it("orders rows by what needs attention across machines, one table row each", async () => {
    using ctx = setup();
    seed(ctx.registry, laptop, [
      task("paused", "Paused one", { enabled: false }),
      task("late", "Due later", { nextRunAt: "2027-01-02T00:00:00.000Z" }),
    ]);
    seed(ctx.registry, desktop, [
      task("soon", "Due soon", { nextRunAt: "2027-01-01T00:00:00.000Z" }),
      task("bad", "Broken", { lastRunStatus: "failed", lastRunAt: "2026-12-01T00:00:00.000Z" }),
    ]);
    await using screen = await renderList(ctx.registry);
    const rows = screen.getByRole("table").getByRole("row");
    await expect.poll(() => rows.nth(1).element().textContent).toContain("Broken");
    await expect.poll(() => rows.nth(2).element().textContent).toContain("Due soon");
    await expect.poll(() => rows.nth(3).element().textContent).toContain("Due later");
    await expect.poll(() => rows.nth(4).element().textContent).toContain("Paused one");
    expect(rows.elements()).toHaveLength(5);
  });

  it("lists a shared task once with a badge for each machine holding it", async () => {
    using ctx = setup();
    const copy = task("everywhere", "Everywhere", { shared: shared as never });
    seed(ctx.registry, laptop, [copy]);
    seed(ctx.registry, desktop, [copy]);
    await using screen = await renderList(ctx.registry);
    const rows = screen.getByRole("table").getByRole("row");
    expect(rows.elements()).toHaveLength(2);
    await expect.poll(() => rows.nth(1).element().textContent).toContain("Everywhere");
    await expect.element(rows.nth(1).getByText("Runs on Laptop")).toBeInTheDocument();
    await expect.element(rows.nth(1).getByText("Runs on Desktop")).toBeInTheDocument();
  });

  it("marks a failed task with the failed badge and a Failing status", async () => {
    using ctx = setup();
    seed(ctx.registry, laptop, [task("bad", "Broken", { lastRunStatus: "failed" })]);
    seed(ctx.registry, desktop, []);
    await using screen = await renderList(ctx.registry);
    const row = screen.getByRole("table").getByRole("row").nth(1);
    await expect.element(row.getByText("failed", { exact: true })).toBeVisible();
    await expect.element(row.getByText("Failing", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Failing (1)" })).toBeVisible();
  });

  it("names its actions after the task and scrolls sideways inside its own container", async () => {
    using ctx = setup();
    await page.viewport(480, 800);
    seed(ctx.registry, laptop, [task("a", "Review issues")]);
    seed(ctx.registry, desktop, []);
    await using screen = await renderList(ctx.registry);
    const table = screen.getByRole("table", { name: "Scheduled tasks" });
    await expect.element(table).toBeVisible();
    for (const name of [
      "Run Review issues now",
      "Pause Review issues",
      "Run history for Review issues",
      "Actions for Review issues",
    ]) {
      await expect.element(screen.getByRole("button", { name })).toBeVisible();
    }
    const headers = table.getByRole("columnheader").elements();
    expect(headers.map((header) => header.getAttribute("scope"))).toEqual(Array(6).fill("col"));
    const container = table.element().parentElement!;
    expect(container.scrollWidth).toBeGreaterThan(container.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });
});
