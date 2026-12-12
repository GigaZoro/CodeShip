import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  type ScheduledTaskListResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { dismissContextMenu } from "../../contextMenuFallback";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { ThreadFolderNameDialogHost } from "../ThreadFolderNameDialog";
import { SidebarPinnedTasksBlock } from "./SidebarPinnedTasks";

const environmentId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("review"),
  title: "Review issues",
  prompt: "Review open issues",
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
  placement: "pinned",
  pinOrderKey: "a0",
  group: null,
};
const tasks = Atom.make(AsyncResult.success<ScheduledTaskListResult>({ tasks: [] }));
const serverTasks = Atom.make(AsyncResult.success<ScheduledTaskListResult>({ tasks: [] }));
const canWrite = Atom.make(true);
const savedFolders = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: ({ environmentId: id }: { environmentId: EnvironmentId }) =>
        id === serverId ? serverTasks : tasks,
      setScheduledTaskPlacement: {
        ...actual.serverEnvironment.setScheduledTaskPlacement,
        permissionAtom: () => canWrite,
      },
      setScheduledTaskGroup: {
        ...actual.serverEnvironment.setScheduledTaskGroup,
        permissionAtom: () => canWrite,
        run: (registry, { input }) =>
          Effect.sync(() => {
            registry.update(tasks, ({ value }) =>
              AsyncResult.success({
                ...value,
                tasks: value.tasks.map((entry) =>
                  entry.id === input.id ? { ...entry, group: input.group } : entry,
                ),
              }),
            );
          }),
      },
    },
  };
});

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadEnvironment: {
      ...actual.threadEnvironment,
      savedFoldersAtom: () => savedFolders,
      saveFolders: {
        ...actual.threadEnvironment.saveFolders,
        permissionAtom: () => canWrite,
        run: (registry, { input: { folders } }) =>
          Effect.sync(() => {
            registry.set(savedFolders, folders);
            return { folders };
          }),
      },
    },
  };
});

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { scheduledTaskSetGroup: true, threadFolders: true } },
    },
  })) as never,
}));

it("creates a folder from the Scheduled context menu and preserves pin order when moving another task into it", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    tasks,
    AsyncResult.success({
      tasks: [
        {
          ...task,
          id: ScheduledTaskId.make("audit"),
          title: "Audit changes",
          pinOrderKey: "a1",
        },
        task,
      ],
    }),
  );
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ul role="tree" aria-label="Sidebar">
        <SidebarPinnedTasksBlock
          environmentIdsKey={JSON.stringify([environmentId])}
          scopedProjectKeys={null}
          projectDisplayNameByKey={new Map()}
          environmentLabelById={new Map()}
          environmentMachineById={new Map()}
          routeThreadKey={null}
          onNavigateToThread={vi.fn()}
        />
      </ul>
      <ThreadFolderNameDialogHost />
    </RegistryContext.Provider>,
  );
  using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };

  await screen.getByRole("treeitem", { name: /^Audit changes/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to folder" }).click();
  const folderMenu = page.getByRole("menu", { name: "Move to folder" });
  await folderMenu.getByRole("menuitem", { name: "New folder…" }).click();
  const dialog = page.getByRole("dialog", { name: "New folder" });
  await dialog.getByRole("textbox", { name: "Folder name" }).fill("Maintenance");
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await vi.waitFor(() => expect(registry.get(savedFolders)).toEqual(["Maintenance"]));

  await screen.getByRole("treeitem", { name: /^Review issues/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to folder" }).click();
  await folderMenu.getByRole("menuitemradio", { name: "Maintenance" }).click();

  const folder = screen.getByRole("treeitem", { name: /^Maintenance/ });
  await folder.click();
  await expect
    .element(screen.getByRole("treeitem", { name: /^Review issues/ }))
    .not.toBeInTheDocument();
  await folder.click();
  const pinnedRows = screen.getByRole("treeitem", { name: /^(Review issues|Audit changes)/ });
  await expect.element(pinnedRows.first()).toHaveAccessibleName(/^Review issues/);
  await expect.element(pinnedRows.last()).toHaveAccessibleName(/^Audit changes/);

  const healthy = {
    ...task,
    group: "Maintenance",
    schedule: { type: "fixed_time" as const, timeOfDay: "09:00" },
  };
  registry.set(
    tasks,
    AsyncResult.success({
      tasks: [
        healthy,
        {
          ...healthy,
          id: ScheduledTaskId.make("audit"),
          title: "Audit changes",
          pinOrderKey: "a1",
        },
      ],
    }),
  );
  await expect.element(folder).toHaveAccessibleName(/2 processes normal/);
  await expect.element(folder).toHaveAttribute("aria-expanded", "false");
  await folder.click();
  await expect.element(pinnedRows.first().getByText("Up", { exact: true })).toBeVisible();
  registry.set(tasks, AsyncResult.success({ tasks: [{ ...task, enabled: false }] }));
  const paused = screen.getByRole("treeitem", { name: /^Review issues/ });
  await expect.element(paused).toHaveAccessibleName(/Paused/);
  expect(paused.getByText("Paused", { exact: true }).elements()).toHaveLength(1);
});

it("shows a task shared by two machines as one row that expands to each machine's copy", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const shared = {
    ...task,
    shared: {
      revision: { at: "2026-09-17T00:00:00.000Z", environmentId },
      project: { type: "none" },
      excludedEnvironmentIds: [],
    },
  } as ScheduledTask;
  registry.set(tasks, AsyncResult.success({ tasks: [shared] }));
  registry.set(
    serverTasks,
    AsyncResult.success({ tasks: [{ ...shared, lastRunStatus: "failed" as const }] }),
  );
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ul role="tree" aria-label="Sidebar" ref={attachSidebarTree}>
        <SidebarPinnedTasksBlock
          environmentIdsKey={JSON.stringify([environmentId, serverId])}
          scopedProjectKeys={null}
          projectDisplayNameByKey={new Map()}
          environmentLabelById={
            new Map([
              [environmentId, "Laptop"],
              [serverId, "Server"],
            ])
          }
          environmentMachineById={new Map()}
          routeThreadKey={null}
          onNavigateToThread={vi.fn()}
        />
      </ul>
    </RegistryContext.Provider>,
  );

  const row = screen.getByRole("treeitem", { name: /^Review issues/ });
  // One machine's failure names that machine instead of reading as healthy or failed everywhere.
  await expect.element(row).toHaveAccessibleName(/Failed on Server/);
  await expect.element(row.getByText("Down", { exact: true })).toBeVisible();
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("treeitem", { name: /^Laptop/ })).not.toBeInTheDocument();
  row.element().focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("treeitem", { name: /^Laptop/ })).toBeInTheDocument();
  await expect
    .element(screen.getByRole("treeitem", { name: /^Server, Failed/ }))
    .toBeInTheDocument();
  row.element().focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
});
