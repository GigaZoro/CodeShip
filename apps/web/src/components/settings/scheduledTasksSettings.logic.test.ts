import { getFormattingLocale } from "~/i18n";
import {
  EnvironmentId,
  ProjectId,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  type ServerConfig,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  ThreadId,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { runConditionInput } from "@t3tools/client-runtime/scheduled-task-run-condition";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  copyTaskDraft,
  scheduledTaskDefaultModel,
  defaultScheduledTaskProjectId,
  matchingProjectId,
  matchesScheduledTaskScope,
  pickedScheduledTaskModel,
  runConditionLostOnTarget,
  scheduleFromDraft,
  scheduleLabel,
  taskToDraft,
  threadScheduledTasks,
  unbindDraftFromThread,
  validateScheduledTasksSearch,
  withDraftProject,
  withScheduledTaskSheet,
  changeDraftProject,
  moveDraftToThread,
} from "./scheduledTasksSettings.logic";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "T3.CodeShip",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const sameIdElsewhere = member("first", serverId);
const groups = [group("t3code", [first, second, third]), group("other", [other, sameIdElsewhere])];
const tasks = [first, second, third, other, sameIdElsewhere].map((project, index) => ({
  id: `task-${index}`,
  environmentId: project.environmentId,
  projectId: project.id,
}));

describe("scheduled task settings scope", () => {
  it.each<{ search: SettingsScopeSearch; expected: string[] }>([
    { search: {}, expected: ["task-0", "task-1", "task-2", "task-3", "task-4"] },
    { search: { machine: laptopId }, expected: ["task-0", "task-1"] },
    { search: { project: "t3code" }, expected: ["task-0", "task-1", "task-2"] },
    { search: { project: "t3code", machine: serverId }, expected: ["task-2"] },
    { search: { project: "t3code", checkout: second.physicalProjectKey }, expected: ["task-1"] },
    { search: { project: "missing" }, expected: [] },
    { search: { machine: "removed" }, expected: [] },
    { search: { project: "t3code", checkout: "removed" }, expected: [] },
    { search: { project: "other", machine: laptopId }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
  });

  it("defaults a new task to a pinned open project, and to an archived one only when scoped to it", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const project = (id: string, pinnedAt: string | null, archivedAt: string | null) => ({
      id: ProjectId.make(id),
      pinnedAt,
      archivedAt,
    });
    const all = resolveSettingsScope({}, groups, environments);
    const scoped = resolveSettingsScope({ project: "t3code" }, groups, environments);
    expect(
      defaultScheduledTaskProjectId([project("a", null, null), project("b", at, null)], all),
    ).toBe("b");
    expect(defaultScheduledTaskProjectId([project("x", null, at)], all)).toBe("");
    expect(defaultScheduledTaskProjectId([project("x", null, at)], scoped)).toBe("x");
  });

  it("matches a project on another machine by repository, origin first, then by name", () => {
    const project = (
      id: string,
      title: string,
      canonicalKey?: string,
      archivedAt?: string,
      originKey?: string,
    ) => ({
      id: ProjectId.make(id),
      title,
      repositoryIdentity:
        canonicalKey === undefined
          ? null
          : {
              canonicalKey,
              ...(originKey === undefined ? {} : { origin: { canonicalKey: originKey } }),
            },
      archivedAt: archivedAt ?? null,
    });
    const candidates = [
      project("renamed", "t3-fork", "github.com/acme/app"),
      project("same-name", "app"),
      project("archived", "notes", undefined, "2026-01-01T00:00:00.000Z"),
    ];
    expect(matchingProjectId(project("x", "app", "github.com/acme/app"), candidates)).toBe(
      "renamed",
    );
    expect(matchingProjectId(project("x", "app"), candidates)).toBe("same-name");
    expect(matchingProjectId(project("x", "notes"), candidates)).toBe("");
    // A fork checked out with its upstream remote finds its copy here before an upstream clone
    // and before a fork of the fork.
    const fork = project("x", "app", "github.com/upstream/app", undefined, "github.com/acme/app");
    expect(
      matchingProjectId(fork, [
        project("upstream", "up", "github.com/upstream/app"),
        project("fork-of-fork", "mine", "github.com/acme/app", undefined, "github.com/me/app"),
        ...candidates,
      ]),
    ).toBe("renamed");
    expect(
      matchingProjectId(project("x", "app", "github.com/acme/app"), [
        project("fork", "t3-fork", "github.com/upstream/app", undefined, "github.com/acme/app"),
      ]),
    ).toBe("fork");
  });

  it("keeps tasks with removed projects manageable at environment scope", () => {
    const removedProject = ProjectId.make("removed");
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({}, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(true);
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({ project: "t3code" }, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(false);
  });
});

const legacyTask: ScheduledTask = {
  id: ScheduledTaskId.make("legacy-task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "worktree", baseRef: "release" },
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

describe("editing scheduled task branch settings", () => {
  it("keeps an omitted origin flag on the local base branch", () => {
    const draft = taskToDraft(legacyTask);
    expect(draft.baseRef).toBe("release");
    expect(draft.startFromOrigin).toBe(false);
  });

  it("leaves the base automatic when a task without a worktree switches to one", () => {
    const draft = taskToDraft({ ...legacyTask, workspaceStrategy: { type: "root" } });
    expect(draft.baseRef).toBe("");
  });
});

it("treats a copied task description as new on the destination", () => {
  const task = { ...legacyTask, description: "Queue health" };
  expect(taskToDraft(task)).toMatchObject({
    description: "Queue health",
    savedDescription: "Queue health",
  });
  expect(copyTaskDraft(task, "Copy")).toMatchObject({
    description: "Queue health",
    savedDescription: "",
  });
});

describe("a task's run condition in the editor", () => {
  const checked: ScheduledTask = {
    ...legacyTask,
    runCondition: { command: "node ~/has-work.mjs", timeoutSeconds: 90 },
  };

  it("round-trips through the draft, into a copy, and clears when emptied", () => {
    const draft = taskToDraft(checked);
    expect(runConditionInput(draft.runCondition)).toEqual({
      command: "node ~/has-work.mjs",
      timeoutSeconds: 90,
    });
    expect(copyTaskDraft(checked, "Copy").runCondition).toEqual(draft.runCondition);
    expect(runConditionInput({ ...draft.runCondition, command: "  " })).toBeNull();
    expect(runConditionInput(taskToDraft(legacyTask).runCondition)).toBeNull();
  });
});

describe("a check the target machine cannot keep", () => {
  const checked = taskToDraft({
    ...legacyTask,
    runCondition: { command: "node ~/has-work.mjs", timeoutSeconds: 90 },
  });
  const unchecked = taskToDraft(legacyTask);

  it.each([
    ["target supports checks", true, checked, false],
    ["target lacks checks and the draft has a command", false, checked, true],
    ["target's config has not arrived and the draft has a command", null, checked, false],
    ["target lacks checks and the command is empty", false, unchecked, false],
    [
      "target lacks checks and the command is blank",
      false,
      { ...checked, runCondition: { ...checked.runCondition, command: "  " } },
      false,
    ],
    [
      "target lacks checks and the trigger is a webhook",
      false,
      { ...checked, scheduleMode: "webhook" },
      false,
    ],
  ] as const)("%s", (_name, targetSupportsRunConditions, draft, lost) => {
    expect(runConditionLostOnTarget({ targetSupportsRunConditions, draft })).toBe(lost);
  });
});

describe("scheduled task groups in the editor draft", () => {
  it("copies the group into a new task, which has nothing stored to clear", () => {
    const grouped = { ...legacyTask, group: "Machine care" };
    expect(taskToDraft(grouped).savedGroup).toBe("Machine care");
    const copy = copyTaskDraft(grouped, "Copy");
    expect(copy.group).toBe("Machine care");
    expect(copy.savedGroup).toBe("");
  });
});

describe("a thread's automations", () => {
  it("lists tasks bound to the thread, that last ran in it, or that sent it a prompt", () => {
    const threadId = ThreadId.make("thread");
    const task = (id: string, fields: Partial<ScheduledTask> = {}): ScheduledTask => ({
      ...legacyTask,
      id: ScheduledTaskId.make(id),
      ...fields,
    });
    const tasks = [
      task("bound", { threadId }),
      task("latest-run", { lastRunThreadId: threadId }),
      task("started-it", { lastRunThreadId: ThreadId.make("newer") }),
      task("elsewhere", { threadId: ThreadId.make("other") }),
    ];
    const turnItems = [
      { type: "user_message", scheduledTaskId: ScheduledTaskId.make("started-it") },
      { type: "assistant_message" },
    ];
    expect(threadScheduledTasks(tasks, threadId, turnItems).map((entry) => entry.id)).toEqual([
      "bound",
      "latest-run",
      "started-it",
    ]);
  });
});

describe("fixed-time scheduled tasks", () => {
  it("pads a stored single-digit hour so the time input shows it", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "9:05" },
    });
    expect(draft.timeOfDay).toBe("09:05");
  });

  it("keeps a fixed run time and rejects a cleared one", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "14:30" },
    });
    expect(scheduleFromDraft(draft)).toEqual({ type: "fixed_time", timeOfDay: "14:30" });
    // A native time input reports "" when it is cleared or only partly filled.
    expect(scheduleFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
  });
});

// Each project has its own machine order, so edits of one must not be saved into another.
describe("the machine order edits in the editor draft", () => {
  const edited = {
    ...taskToDraft(legacyTask),
    sharedMachineOrder: [serverId, laptopId],
    sharedRemovedMachineIds: [EnvironmentId.make("gone")],
    sharedWitness: "none" as const,
  };
  const cleared = { sharedMachineOrder: null, sharedRemovedMachineIds: [], sharedWitness: null };

  it.each([
    { name: "picking another project", move: () => changeDraftProject(edited, "project-b") },
    {
      name: "moving to a thread of another project",
      move: () =>
        moveDraftToThread(edited, {
          id: ThreadId.make("thread-b"),
          projectId: ProjectId.make("project-b"),
        }),
    },
    { name: "landing on another machine's project", move: () => withDraftProject(edited, "p2") },
  ])("are dropped on $name", ({ move }) => {
    expect(move()).toMatchObject(cleared);
  });

  it("are kept while the project stays", () => {
    expect(withDraftProject(edited, edited.projectId)).toBe(edited);
  });
});

describe("scheduled task destination", () => {
  it("unbinding leaves the shared checkout for a new worktree from the remote", () => {
    const rootBound = taskToDraft({
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      workspaceStrategy: { type: "root" },
    });
    expect(unbindDraftFromThread(rootBound)).toMatchObject({
      threadId: "",
      workspaceMode: "worktree",
      startFromOrigin: true,
    });
  });
});

describe("one-time scheduled tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips the run time through the local date-time input", () => {
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...legacyTask, schedule: { type: "once", runAt } });
    expect(draft.scheduleMode).toBe("once");
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt });
    const moved = scheduleFromDraft({ ...draft, runAt: "2026-11-04T09:30" });
    expect(moved).toEqual({ type: "once", runAt: new Date("2026-11-04T09:30").toISOString() });
    expect(scheduleFromDraft({ ...draft, runAt: "" })).toBeNull();
  });

  it("rejects a time skipped by daylight saving", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2027-03-14T18:00:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2027-03-14T02:30" })).toBeNull();
  });

  it("keeps the saved offset when an edit stays in an hour that repeats", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    // 01:30 PST, the second 01:30 on 2026-11-01.
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2026-11-01T09:30:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2026-11-01T01:35" })).toEqual({
      type: "once",
      runAt: "2026-11-01T09:35:00.000Z",
    });
  });
});

describe("webhook scheduled tasks", () => {
  const signature = { header: "x-signature", encoding: "base64", prefix: "" } as const;
  const webhookTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "webhook", signature },
    webhook: { path: "/api/hooks/legacy-task/token", url: null, hasSecret: true },
  };

  it("round-trips dedupe settings, clears them, and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 10,
    };
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, dedupe },
    });
    expect(scheduleFromDraft(draft)).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: " \n ",
        coalesceKey: " \t ",
        coalesceWindowSeconds: "",
      }),
    ).toMatchObject({ dedupe: {} });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: `  ${dedupe.replayKey}  `,
        coalesceKey: `\t${dedupe.coalesceKey}\n`,
      }),
    ).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toMatchObject({ dedupe: {} });
    expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds: "" })).toMatchObject({
      dedupe: { replayKey: dedupe.replayKey, coalesceKey: dedupe.coalesceKey },
    });
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

  it("keeps a stored secret when the secret field is left blank", () => {
    const draft = taskToDraft(webhookTask);
    expect(draft.scheduleMode).toBe("webhook");
    expect(draft.signatureSecret).toBe("");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
    const standard = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: { scheme: "standard-webhooks" } },
    });
    expect(standard.signatureScheme).toBe("standard-webhooks");
    expect(scheduleFromDraft(standard)).toEqual({
      type: "webhook",
      signature: { scheme: "standard-webhooks" },
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
  });

  it("round-trips the max age, treats blank as no limit, and rejects an invalid limit", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 90 },
    });
    expect(draft.maxDeliveryAgeMinutes).toBe("90");
    expect(scheduleFromDraft(draft)).toMatchObject({ maxDeliveryAgeMinutes: 90 });
    for (const blank of ["", "  "]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: blank })).toMatchObject({
        maxDeliveryAgeMinutes: null,
        dedupe: {},
      });
    }
    for (const invalid of ["0", "-5", "1.5", "abc", "1441"]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: invalid })).toBeNull();
    }
  });

  it("sends filters only when the form changed them", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.action", op: "in", value: ["opened", "reopened"] },
    ] as const;
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, filters },
    });
    expect(draft.filters.map((filter) => filter.op)).toEqual(["equals", "in"]);
    // A title-only save leaves the key out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(0, 1) })).toMatchObject({
      filters: filters.slice(0, 1),
    });
    // Removing every row is a change, so it clears the stored filters.
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    // A copy has nothing stored yet, so it sends the filters it starts with.
    const copy = copyTaskDraft(
      { ...webhookTask, schedule: { type: "webhook", signature, filters } },
      "Copy",
    );
    expect(copy.editingId).toBeNull();
    expect(scheduleFromDraft(copy)).toMatchObject({ filters });
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [{ id: "f1", path: "body.action", op: "in", value: " , " }],
      }),
    ).toBeNull();
  });
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const resolve = (
    value: ServerConfig,
    project: { id: typeof projectId; defaultModelSelection?: typeof projectSelection } | null,
  ) =>
    scheduledTaskDefaultModel(
      value.settings,
      project,
      deriveProviderInstanceEntries(value.providers),
      null,
    );
  it("uses the advertised default instead of catalog order when no default is configured", () => {
    expect(
      resolve({ ...config, settings: { ...config.settings, defaultModelSelection: null } }, null),
    ).toEqual({ instanceId, model: "catalog-default" });
  });
  it("keeps the explicit project default when its provider is unavailable", () => {
    expect(
      resolve(config, {
        id: projectId,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("unavailable"),
          model: "missing",
        },
      }),
    ).toEqual({ instanceId: "unavailable", model: "missing" });
  });
  it("prefers the scheduled tasks model over the project default", () => {
    const tasksModel = { instanceId: ProviderInstanceId.make("claude"), model: "opus" };
    expect(
      resolve(
        { ...config, settings: { ...config.settings, scheduledTaskModelSelection: tasksModel } },
        {
          id: projectId,
          defaultModelSelection: { instanceId, model: "project-default" },
        },
      ),
    ).toEqual(tasksModel);
  });
});

it("rejects dedupe templates without a request placeholder", () => {
  const draft = taskToDraft({ ...legacyTask, schedule: { type: "webhook", signature: null } });
  expect(scheduleFromDraft({ ...draft, replayKey: "literal" })).toBeNull();
  expect(scheduleFromDraft({ ...draft, coalesceKey: "{{body.bad" })).toBeNull();
});

describe("a task that reads its prompt from a file", () => {
  const lastRead = { at: "2026-11-12T08:00:00.000Z", ref: "origin/main", commit: "abcdef1234567" };
  const fileTask: ScheduledTask = {
    ...legacyTask,
    prompt: "Do the daily thing",
    promptFile: { path: "automations/daily.md", lastRead },
  };

  it("opens in file mode and a copy starts unread", () => {
    expect(taskToDraft(fileTask)).toMatchObject({
      promptSource: "file",
      promptFile: "automations/daily.md",
      savedPromptFile: "automations/daily.md",
      promptLastRead: lastRead,
      prompt: "Do the daily thing",
    });
    expect(copyTaskDraft(fileTask, "Copy")).toMatchObject({
      promptSource: "file",
      savedPromptFile: null,
      promptLastRead: null,
    });
  });
});

// The host locale's clock for a wall time, so these pass in any locale (digits, day period, zero padding).
function clock(hour12: boolean, hour: number, minute: number) {
  return new Intl.DateTimeFormat(getFormattingLocale(), {
    hour: "numeric",
    minute: "2-digit",
    hour12,
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hour, minute));
}

it("appends the server zone only to fixed-time schedule labels", () => {
  expect(scheduleLabel({ type: "fixed_time", timeOfDay: "16:31" }, "24-hour", "Etc/UTC")).toBe(
    `Daily at ${clock(false, 16, 31)} UTC`,
  );
  expect(scheduleLabel({ type: "fixed_time", timeOfDay: "09:00" }, "24-hour")).toBe(
    `Daily at ${clock(false, 9, 0)}`,
  );
  expect(scheduleLabel({ type: "interval", everyMs: 60_000 }, "24-hour", "Etc/UTC")).toBe(
    "Every 1 min",
  );
  expect(scheduleLabel({ type: "webhook", signature: null }, "24-hour", "Etc/UTC")).toBe(
    "On webhook",
  );
});

it("shows schedule times in the Time format setting", () => {
  const daily = { type: "fixed_time", timeOfDay: "17:30" } as const;
  expect(scheduleLabel(daily, "24-hour")).toBe(`Daily at ${clock(false, 17, 30)}`);
  expect(scheduleLabel(daily, "12-hour")).toBe(`Daily at ${clock(true, 17, 30)}`);
  const midnight = scheduleLabel({ type: "fixed_time", timeOfDay: "0:05" }, "24-hour");
  expect(midnight).toBe(`Daily at ${clock(false, 0, 5)}`);
  // An h24 clock would print midnight as 24:05 in both the label and the helper.
  expect(midnight).not.toContain("24");

  // A local wall time, so the label reads 17:30 in any host zone.
  const runAt = new Date(2026, 10, 20, 17, 30);
  const once = { type: "once", runAt: runAt.toISOString() } as const;
  for (const hour12 of [false, true]) {
    const dateTime = new Intl.DateTimeFormat(getFormattingLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
      hour12,
    }).format(runAt);
    expect(scheduleLabel(once, hour12 ? "12-hour" : "24-hour")).toBe(`Once, ${dateTime}`);
  }
});

describe("pickedScheduledTaskModel", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const plain = {
    instanceId,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };

  it("keeps a plain selection's options when its own model is picked again", () => {
    expect(pickedScheduledTaskModel(plain, instanceId, "gpt-5.4")).toBeNull();
  });

  it("turns an Auto pick on the same model into that plain model", () => {
    expect(
      pickedScheduledTaskModel({ ...plain, quotaAwareAuto: true }, instanceId, "gpt-5.4"),
    ).toEqual({
      instanceId,
      model: "gpt-5.4",
    });
  });

  it("selects another model as named", () => {
    expect(pickedScheduledTaskModel(plain, instanceId, "gpt-5.5")).toEqual({
      instanceId,
      model: "gpt-5.5",
    });
  });
});

describe("scheduledTaskDefaultModel", () => {
  it("skips pay-per-use accounts on automatic fallback while keeping explicit defaults", () => {
    const paidId = ProviderInstanceId.make("claude_api");
    const planId = ProviderInstanceId.make("claude_plan");
    const paid: ServerConfig["providers"][number] = {
      instanceId: paidId,
      driver: ProviderDriverKind.make("claudeAgent"),
      billingKind: "payPerUse",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-08T00:00:00.000Z",
      models: [
        {
          slug: "claude-opus-4-8",
          name: "Opus",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const plan = {
      ...paid,
      instanceId: planId,
      billingKind: "plan" as const,
      models: [
        {
          slug: "claude-sonnet-4-8",
          name: "Sonnet",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    const entries = deriveProviderInstanceEntries([paid, plan]);
    const paidOnly = deriveProviderInstanceEntries([paid]);
    expect(scheduledTaskDefaultModel(DEFAULT_SERVER_SETTINGS, null, entries, null)).toEqual({
      instanceId: planId,
      model: "claude-sonnet-4-8",
    });
    expect(scheduledTaskDefaultModel(DEFAULT_SERVER_SETTINGS, null, paidOnly, null)).toBeNull();
    const explicitPaid = { instanceId: paidId, model: "claude-opus-4-8" };
    expect(
      scheduledTaskDefaultModel(
        { ...DEFAULT_SERVER_SETTINGS, scheduledTaskModelSelection: explicitPaid },
        null,
        paidOnly,
        null,
      ),
    ).toEqual(explicitPaid);
  });
});

describe("scheduled task sheet search", () => {
  it("bounds ids and drops views that name no task", () => {
    const long = "x".repeat(5000);
    expect(validateScheduledTasksSearch({ taskId: long, environmentId: long }).taskId).toHaveLength(
      200,
    );
    expect(validateScheduledTasksSearch({ taskId: "t", view: "bogus" }).view).toBeUndefined();
    expect(validateScheduledTasksSearch({ view: "deliveries" }).view).toBeUndefined();
    expect(validateScheduledTasksSearch({ taskId: "t", view: "deliveries" }).view).toBe(
      "deliveries",
    );
  });

  it("keeps new-task creation free of any task", () => {
    const search = validateScheduledTasksSearch({ taskId: "t", environmentId: "e", view: "new" });
    expect(search).toMatchObject({ view: "new", taskId: undefined, environmentId: undefined });
  });

  it("does not end an id on half a surrogate pair", () => {
    const search = validateScheduledTasksSearch({ taskId: `${"x".repeat(199)}\u{1F600}` });
    expect(search.taskId).toBe("x".repeat(199));
  });

  it("swaps the sheet params and leaves the scope alone", () => {
    const open = withScheduledTaskSheet(
      { machine: "laptop", taskId: ScheduledTaskId.make("old") },
      { view: "new" },
    );
    expect(open).toEqual({ machine: "laptop", view: "new" });
    expect(withScheduledTaskSheet(open, null)).toEqual({ machine: "laptop" });
  });
});
