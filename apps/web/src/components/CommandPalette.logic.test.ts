import { threadKey } from "@t3tools/client-runtime/state/entities";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  newThreadNoProjectIndex,
  buildNestedSearchItems,
  resolveCommandPaletteProject,
  buildMessageMatchItem,
  buildThreadActionItems,
  buildLinkedThreadActionItems,
  filterPinnedBrowseEntries,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  paletteItemCommandId,
  palettePickCommandId,
  type CommandPaletteActionItem,
  type CommandPaletteItem,
  type CommandPaletteSubmenuItem,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("linked pull request thread navigation", () => {
  it("keeps archived relations searchable and routes them through the PR environment", async () => {
    const environmentId = EnvironmentId.make("remote");
    const id = ThreadId.make("archived-thread");
    const runThread = vi.fn(async () => {});
    const query = "https://github.com/acme/web/pull/42";
    const linkedThreads = {
      environmentId,
      threads: [
        {
          id,
          projectId: ProjectId.make("project"),
          title: "Completed work",
          archivedAt: "2026-09-01T00:00:00.000Z",
        },
      ],
    };
    const state = reduceCommandPaletteUiState(
      { open: false, mode: "command", openIntent: null, session: 0 },
      {
        _tag: "OpenSearch",
        query,
        linkedThreads,
      },
    );
    expect(state.openIntent).toEqual({ kind: "search", query, linkedThreads });
    const items = buildLinkedThreadActionItems({ ...linkedThreads, query, icon: null, runThread });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items)).toEqual(items);
    expect(items[0]).toMatchObject({
      description: "Archived thread",
      targetThreadRef: { environmentId, threadId: id },
    });
    await items[0]?.run();
    expect(runThread).toHaveBeenCalledWith({ environmentId, id });
  });
});

describe("reduceCommandPaletteUiState", () => {
  it("keeps the session on dismissal and advances it on keyboard reopen", () => {
    const open: CommandPaletteUiState = {
      open: true,
      mode: "command",
      openIntent: null,
      session: 1,
    };
    const toggle = { _tag: "ToggleMode", mode: "command" } as const;
    const closed = reduceCommandPaletteUiState(open, toggle);
    expect(closed).toMatchObject({ open: false, session: 1 });
    expect(reduceCommandPaletteUiState(closed, toggle)).toMatchObject({ open: true, session: 2 });
  });

  it("opens PR search from another overlay and replaces an earlier search", () => {
    const first = reduceCommandPaletteUiState(
      { open: true, mode: "files", openIntent: null, session: 0 },
      {
        _tag: "OpenSearch",
        query: "https://github.com/acme/web/pull/7",
      },
    );
    expect(first).toEqual({
      open: true,
      mode: "command",
      openIntent: { kind: "search", query: "https://github.com/acme/web/pull/7" },
      session: 1,
    });
    const second = reduceCommandPaletteUiState(first, {
      _tag: "OpenSearch",
      query: "https://github.com/acme/web/pull/8",
    });
    expect(second.openIntent).toEqual({
      kind: "search",
      query: "https://github.com/acme/web/pull/8",
    });
    // The second intent starts a new session, so the open palette starts over from it.
    expect(second.session).toBe(2);
    expect(
      reduceCommandPaletteUiState(second, { _tag: "SetOpen", open: false }).openIntent,
    ).toBeNull();
  });

  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenRecentThreads" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "recent-threads" },
      session: 3,
    });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("sends the user to connect an environment when none can add a project", () => {
    expect(resolveAddProjectEntry([], null)).toEqual({ kind: "connect-environment" });
  });

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });

  it("goes straight to sources for the only environment", () => {
    expect(resolveAddProjectEntry([{ environmentId: local }], local)).toEqual({
      kind: "choose-source",
      environmentId: local,
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildThreadActionItems", () => {
  it("keeps threads apart when two environments share a thread ID", async () => {
    const local = makeThread();
    const remote = makeThread({ environmentId: EnvironmentId.make("remote-copy") });
    const runThread = vi.fn(async () => {});
    const items = buildThreadActionItems({
      threads: [local, remote],
      activeThread: remote,
      projectByKey: new Map([
        [`${local.environmentId}:${local.projectId}`, { title: "Local project" }],
        [`${remote.environmentId}:${remote.projectId}`, { title: "Remote project" }],
      ]),
      icon: null,
      runThread,
    });
    expect(new Set(items.map((item) => item.value)).size).toBe(2);
    const remoteItem = items.find((item) => item.description === "Remote project · Current thread");
    await remoteItem?.run();
    expect(runThread).toHaveBeenCalledWith(remote);
  });

  it("ranks thread title matches ahead of contextual project-name matches", () => {
    const threadItems = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-context-match"),
          title: "Fix navbar spacing",
          latestUserMessageAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-title-match"),
          title: "Project kickoff notes",
          createdAt: "2026-03-02T00:00:00.000Z",
          latestUserMessageAt: "2026-03-19T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map([[`${LOCAL_ENVIRONMENT_ID}:${PROJECT_ID}`, { title: "Project" }]]),
      icon: null,
      runThread: async (_thread) => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: threadItems,
      now: Date.parse("2026-03-20T00:00:00.000Z"),
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.value).toBe("threads-search");
    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:thread-title-match",
      "thread:environment-local:thread-context-match",
    ]);
  });

  it("searches submenu options from the root and from a submenu with no match", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const projects = [action("new-thread-in:t3code", "t3code"), action("new-thread-in:web", "web")];
    const newThreadIn = {
      kind: "submenu" as const,
      value: "action:new-thread-in",
      searchTerms: ["new thread"],
      title: "New thread in...",
      icon: null,
      addonIcon: null,
      groups: [{ value: "projects", label: "Projects", items: projects }],
    };
    const addProject = action("action:add-project", "Add project");
    const rootGroups = [{ value: "actions", label: "Actions", items: [newThreadIn, addProject] }];
    const search = (query: string, isInSubmenu: boolean) =>
      filterCommandPaletteGroups({
        activeGroups: isInSubmenu ? newThreadIn.groups : rootGroups,
        query,
        isInSubmenu,
        allOptions: {
          rootGroups,
          nestedItems: buildNestedSearchItems([newThreadIn, addProject], query),
        },
        projectSearchItems: [],
        threadSearchItems: [
          ...buildThreadActionItems({
            threads: [makeThread({ title: "Thread about t3code" })],
            projectByKey: new Map(),
            icon: null,
            runThread: async () => undefined,
          }),
        ],
      }).map((group) => [group.label, group.items.map((item) => item.title)]);

    expect(search("new thread in t3code", false)[0]).toEqual([
      "Suggestions",
      ["New thread in t3code"],
    ]);
    expect(search("new thread", false).map(([label]) => label)).not.toContain("Suggestions");
    expect(search("t3", true)).toEqual([["Projects", ["t3code"]]]);
    expect(search("add project", true)).toEqual([["Actions", ["Add project"]]]);
  });

  it("lists message matches last, once, without moving the title matches above them", () => {
    const threads = [
      makeThread({ id: ThreadId.make("title"), title: "Disable Convex schema validation" }),
      makeThread({ id: ThreadId.make("message"), title: "Fix schema validation" }),
    ];
    const items = buildThreadActionItems({
      threads,
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const filter = (threadMessageItems: typeof items) =>
      filterCommandPaletteGroups({
        activeGroups: [],
        query: "convex",
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: items,
        threadMessageItems,
      }).map((group) => [group.label, group.items.map((item) => item.value)]);

    const before = filter([]);
    // The server matched both; the title match stays where it was.
    const after = filter([items[0]!, items[1]!].toReversed());
    expect(before).toEqual([["Threads", ["thread:environment-local:title"]]]);
    expect(after).toEqual([
      ["Threads", ["thread:environment-local:title"]],
      ["In messages", ["thread:environment-local:message"]],
    ]);
  });

  it("lists a message match without a side panel target, since find only follows it in the main view", () => {
    const [item] = buildThreadActionItems({
      threads: [makeThread({ title: "Fix schema validation" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    expect(item?.targetThreadRef).toBeDefined();
    const row = buildMessageMatchItem(item!, { source: "user", snippet: "schema" }, "schema");
    expect(row).toMatchObject({
      value: item!.value,
      threadContentMatch: { source: "user", snippet: "schema", query: "schema" },
    });
    expect(row.targetThreadRef).toBeUndefined();
  });

  it("keeps an active thread first while its title is typed, above settings and actions", () => {
    const now = Date.parse("2026-10-23T00:00:00.000Z");
    const action = (value: string, title: string, searchTerms: string[] = [title]) => ({
      kind: "action" as const,
      value,
      searchTerms,
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Compaction prompt timing and cache age",
          latestUserMessageAt: "2026-10-11T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const firstGroup = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:copy", "Copy thread ID")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        settingsSearchItems: [
          action("setting:compact", "Compact idle threads"),
          action("setting:providers", "Providers", ["Providers", "compatibility"]),
        ],
        threadSearchItems,
        now,
      })[0]?.label;

    for (const query of ["comp", "compa", "compac", "compact", "compacti", "compaction"]) {
      expect(firstGroup(query), query).toBe("Threads");
    }
  });

  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("runs the command for its whole name over a thread with that title, and lists the open thread last", () => {
    const threads = [
      makeThread({ id: ThreadId.make("thread-new"), title: "New thread" }),
      makeThread({ id: ThreadId.make("thread-open"), title: "New thread layout" }),
      makeThread({ id: ThreadId.make("thread-other"), title: "New thread button" }),
    ];
    const threadSearchItems = buildThreadActionItems({
      threads,
      activeThread: threads[1]!,
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:new-thread",
              searchTerms: ["New thread in t3code"],
              title: "New thread in t3code",
              icon: null,
              run: async () => undefined,
            },
          ],
        },
      ],
      query: "new thread",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems,
    });
    expect(groups.map((group) => group.label)).toEqual(["Actions", "Threads"]);
    expect(groups[1]?.items.at(-1)?.title).toBe("New thread layout");
  });

  it("lists a project above threads that only hold its name when the name is typed", () => {
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Lakebed performance gains" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const projectSearchItems = [
      {
        kind: "action" as const,
        value: "project:lakebed",
        searchTerms: ["Lakebed", "/code/lakebed"],
        title: "Lakebed",
        icon: null,
        run: async () => undefined,
      },
    ];
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [],
        query,
        isInSubmenu: false,
        projectSearchItems,
        threadSearchItems,
      }).map((group) => group.label);
    expect(labels("lakebed")).toEqual(["Projects", "Threads"]);
    expect(labels("lake")).toEqual(["Threads", "Projects"]);
  });

  it("keeps a command first over a thread in daily use that matches as well", () => {
    const now = Date.parse("2026-10-23T00:00:00.000Z");
    const threadSearchItems = buildThreadActionItems({
      threads: [
        makeThread({
          title: "New onboarding flow",
          latestUserMessageAt: "2026-10-22T00:00:00.000Z",
          opens: { openedAt: Date.parse("2026-10-22T00:00:00.000Z"), score: 7, picks: [] },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:new-thread",
              searchTerms: ["new thread", "chat"],
              title: "New thread",
              icon: null,
              run: async () => undefined,
            },
          ],
        },
      ],
      query: "new",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems,
      now,
    });
    expect(groups.map((group) => group.label)).toEqual(["Actions", "Threads"]);
  });

  it("ranks an order-independent setting title match above a split context match", () => {
    const settingsSearchItems = [
      {
        kind: "action" as const,
        value: "setting:context-match",
        searchTerms: ["Pairing settings", "remote backend"],
        title: "Context match",
        icon: null,
        run: async () => undefined,
      },
      {
        kind: "action" as const,
        value: "setting:remote-pairing",
        searchTerms: ["Remote pairing", "connections"],
        title: "Remote pairing",
        icon: null,
        run: async () => undefined,
      },
    ];

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "pairing remote",
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems,
      threadSearchItems: [],
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.value).toBe("settings-search");
    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "setting:remote-pairing",
      "setting:context-match",
    ]);
  });

  it("searches a styled command title by its plain text", () => {
    const groups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:new-thread",
              searchTerms: ["new thread", "chat"],
              // Styled: not a string, so only `searchTitle` holds its words.
              title: ["New thread in ", "t3code"],
              searchTitle: "New thread in t3code",
              icon: null,
              run: async () => undefined,
            },
          ],
        },
      ],
      query: "> new t3code",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:new-thread",
    ]);
  });

  it("forgives a typo in a setting name when nothing matches exactly", () => {
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "keybindngs",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
      settingsSearchItems: [
        {
          kind: "action",
          value: "setting:keybindings",
          title: "Keybindings",
          searchTerms: ["Keybindings", "General", "shortcuts"],
          icon: null,
          run: async () => undefined,
        },
      ],
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "setting:keybindings",
    ]);
  });

  it("normalizes case independently of the host locale", () => {
    const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
    const localeLowerCase = vi
      .spyOn(String.prototype, "toLocaleLowerCase")
      .mockImplementation(function (this: string) {
        return toLocaleLowerCase.call(this, "tr");
      });
    try {
      const groups = filterCommandPaletteGroups({
        activeGroups: [],
        query: "GIT",
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: [],
        settingsSearchItems: [
          {
            kind: "action",
            value: "setting:version-control",
            title: "Version control",
            searchTerms: ["git"],
            icon: null,
            run: async () => undefined,
          },
        ],
      });
      expect(groups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
        "setting:version-control",
      ]);
    } finally {
      localeLowerCase.mockRestore();
    }
  });

  it("surfaces threads when the query is their ID, without outranking title matches", () => {
    const idThread = makeThread({
      id: ThreadId.make("thread-alpha-1234"),
      title: "Unrelated work",
      latestUserMessageAt: "2026-03-05T00:00:00.000Z",
    });
    const titleThread = makeThread({
      id: ThreadId.make("thread-other-9999"),
      title: "Fix thread-alpha-1234 flakes",
      latestUserMessageAt: "2026-03-04T00:00:00.000Z",
    });
    const items = buildThreadActionItems({
      threads: [idThread, titleThread],
      projectByKey: new Map([[`${LOCAL_ENVIRONMENT_ID}:${PROJECT_ID}`, { title: "T3.CodeShip" }]]),
      icon: null,
      runThread: async (_thread) => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "  THREAD-ALPHA-1234  ",
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems: [],
      threadSearchItems: items,
      now: Date.parse("2026-03-05T00:00:00.000Z"),
    });

    expect(groups.flatMap((group) => group.items)).toEqual([
      expect.objectContaining({ value: `thread:${LOCAL_ENVIRONMENT_ID}:${titleThread.id}` }),
      expect.objectContaining({ value: `thread:${LOCAL_ENVIRONMENT_ID}:${idThread.id}` }),
    ]);
  });

  it("hides subagent threads and tasks shown under their parent but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({ id: delegatedId, title: "Delegated task" }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      delegatedUnderParent: new Set([
        threadKey({ environmentId: LOCAL_ENVIRONMENT_ID, threadId: delegatedId }),
      ]),
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          latestUserMessageAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          latestUserMessageAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
      now: Date.parse("2026-03-20T00:00:00.000Z"),
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("breaks ties between equal matches by latest user message", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("prefix-stale"),
          title: "Auth refactor",
          updatedAt: "2026-03-20T00:00:00.000Z",
          latestUserMessageAt: "2025-09-01T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-fresh"),
          title: "Fix auth refresh",
          updatedAt: "2026-03-10T00:00:00.000Z",
          latestUserMessageAt: "2026-03-10T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
      now: Date.parse("2026-03-20T00:00:00.000Z"),
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-fresh",
      "thread:environment-local:prefix-stale",
    ]);
  });
});

describe("filterPinnedBrowseEntries", () => {
  it("matches an existing pinned destination without Windows casing", () => {
    const windowsEntries = [
      { name: "Repo", fullPath: "C:\\projects\\Repo" },
      { name: "work", fullPath: "C:\\projects\\work" },
    ];
    expect(
      filterPinnedBrowseEntries({
        browseEntries: windowsEntries,
        filterQuery: "repo",
        pinnedDirectoryName: "repo",
        caseSensitive: false,
      }),
    ).toEqual({
      visibleEntries: windowsEntries,
      exactEntry: windowsEntries[0],
    });
    const decomposed = { name: "De\u0301veloppement", fullPath: "/Users/me/De\u0301veloppement" };
    expect(
      filterPinnedBrowseEntries({
        browseEntries: [decomposed],
        filterQuery: "D\u00e9veloppement",
        pinnedDirectoryName: "repo",
        caseSensitive: true,
      }).exactEntry,
    ).toBe(decomposed);
    expect(
      filterPinnedBrowseEntries({
        browseEntries: [
          { name: "\u212B", fullPath: "/home/me/\u212B" },
          { name: "A\u030A", fullPath: "/home/me/A\u030A" },
        ],
        filterQuery: "\u00C5",
        pinnedDirectoryName: "repo",
        caseSensitive: true,
      }).exactEntry,
    ).toBeNull();
  });
});

it.each([
  "#10839",
  "10839",
  "pingdotgg/t3code#10839",
  "https://github.com/pingdotgg/t3code/pull/10839",
])("finds linked threads from PR query %s", (query) => {
  const items = buildThreadActionItems({
    threads: [
      makeThread({
        title: "Implementation",
        pullRequests: [
          {
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 10839,
            url: "https://github.com/pingdotgg/t3code/pull/10839",
            source: "manual",
            linkedAt: "2026-09-08T00:00:00Z",
            snapshot: null,
            stack: null,
          },
        ],
      }),
      makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
    ],
    projectByKey: new Map(),
    icon: null,
    runThread: async () => undefined,
  });
  const groups = filterCommandPaletteGroups({
    activeGroups: [],
    query,
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: items,
  });
  expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
    "Implementation",
  ]);
});

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });

  it("cannot return to an old picker after a new search replaces it", () => {
    let state = reduceCommandPaletteSearchState(createCommandPaletteSearchState("old"), {
      type: "push",
      view: picker,
    });
    state = reduceCommandPaletteSearchState(state, { type: "reset", query: "fresh" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("fresh");
    expect(state.views).toHaveLength(0);
  });
});

describe("returning from file and content search", () => {
  const root: CommandPaletteUiState = {
    open: true,
    mode: "command",
    openIntent: null,
    session: 0,
  };
  const query = "https://github.com/acme/web/pull/7";
  const context = {
    query,
    linkedThreadSearch: {
      kind: "search" as const,
      query,
      linkedThreads: {
        environmentId: EnvironmentId.make("remote"),
        threads: [
          {
            id: ThreadId.make("linked-thread"),
            projectId: ProjectId.make("project"),
            title: "Completed work",
            archivedAt: "2026-09-01T00:00:00.000Z",
          },
        ],
      },
    },
  };

  it.each(["files", "content"] as const)(
    "Escape from %s restores the query and linked-thread results",
    (mode) => {
      const child = reduceCommandPaletteUiState(root, { _tag: "OpenChildSearch", mode, context });
      expect(child.mode).toBe(mode);
      const returned = reduceCommandPaletteUiState(child, { _tag: "BackToCommand" });
      expect(returned).toEqual({ ...root, restoredSearch: context });
      expect(reduceCommandPaletteUiState(returned, { _tag: "BackToCommand" })).toEqual(returned);
    },
  );

  it("closing a child search discards its return context before reopening", () => {
    const child: CommandPaletteUiState = { ...root, mode: "files", parentSearch: context };
    const closed = reduceCommandPaletteUiState(child, { _tag: "SetOpen", open: false });
    expect(closed).toEqual({ open: false, mode: "files", openIntent: null, session: 0 });
    expect(reduceCommandPaletteUiState(closed, { _tag: "BackToCommand" })).toEqual(closed);
    expect(reduceCommandPaletteUiState(closed, { _tag: "SetOpen", open: true })).toEqual({
      ...root,
      session: 1,
    });
  });
});

it("resolves project metadata and browse roots within the active environment", () => {
  const local = { title: "Local project", workspaceRoot: "/local/repo" };
  const remote = { title: "Remote project", workspaceRoot: "/remote/repo" };
  const projects = new Map([
    ["local:shared-project", local],
    ["remote:shared-project", remote],
  ]);
  expect(
    resolveCommandPaletteProject(projects, EnvironmentId.make("local"), PROJECT_ID),
  ).toBeUndefined();
  const sharedId = ProjectId.make("shared-project");
  expect(resolveCommandPaletteProject(projects, EnvironmentId.make("local"), sharedId)).toBe(local);
  expect(resolveCommandPaletteProject(projects, EnvironmentId.make("remote"), sharedId)).toBe(
    remote,
  );
  expect(resolveCommandPaletteProject(projects, null, sharedId)).toBeUndefined();
  expect(resolveCommandPaletteProject(projects, EnvironmentId.make("local"), null)).toBeUndefined();
});

describe("newThreadNoProjectIndex", () => {
  const entry = (pinned = false, isPreferred = false, isScratch = false) => ({
    pinned,
    isPreferred,
    isScratch,
  });

  it("goes after the pinned projects and the first unpinned one", () => {
    expect(newThreadNoProjectIndex([entry(false, true), entry(true), entry(true), entry()])).toBe(
      3,
    );
    expect(newThreadNoProjectIndex([entry(false, true), entry(), entry(false, false, true)])).toBe(
      1,
    );
  });

  it("keeps a pinned or current scratch project in its own place", () => {
    expect(newThreadNoProjectIndex([entry(false, true, true), entry()])).toBe(0);
    expect(newThreadNoProjectIndex([entry(true), entry(true, false, true), entry()])).toBe(1);
  });
});

describe("paletteItemCommandId", () => {
  const row = (fields: Partial<CommandPaletteItem>): CommandPaletteItem => ({
    kind: "action",
    value: "",
    searchTerms: [],
    title: "",
    icon: null,
    ...fields,
  });

  it("counts a row by its command, or by its action's kind without the ids after it", () => {
    expect([
      paletteItemCommandId(row({ value: "action:x", shortcutCommand: "sidebar.toggle" })),
      paletteItemCommandId(row({ value: "action:new-thread" })),
      paletteItemCommandId(row({ value: "action:ask-agent:review-my-diff" })),
    ]).toEqual(["sidebar.toggle", "action:new-thread", "action:ask-agent"]);
  });

  it("counts nothing for a row that picks a thread, a project or a file", () => {
    const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("t") };
    expect([
      paletteItemCommandId(row({ value: "thread:t", threadRef: thread })),
      paletteItemCommandId(row({ value: "action:jump", shortcutCommand: "thread.jump.1" })),
      paletteItemCommandId(row({ value: "project:secret-project" })),
    ]).toEqual([null, null, null]);
  });

  it("counts every choice a command lists as that command, and other choices as their kind", () => {
    expect([
      paletteItemCommandId(
        row({
          value: "action:thread-snooze:1h",
          shortcutCommand: "thread.snooze",
          choiceOf: "thread.snooze",
        }),
      ),
      paletteItemCommandId(
        row({ value: "action:thread-snooze:custom", choiceOf: "thread.snooze" }),
      ),
      paletteItemCommandId(
        row({ value: "action:thread-preference:color:red", choiceOf: "thread.color" }),
      ),
      paletteItemCommandId(
        row({ value: "action:workspace-focus:-1", shortcutCommand: "workspace.focusPrevious" }),
      ),
      paletteItemCommandId(row({ value: "thread-action:tag:add:client-secret" })),
      paletteItemCommandId(row({ value: "thread-action:pin", shortcutCommand: "thread.pin" })),
    ]).toEqual([
      "thread.snooze",
      "thread.snooze",
      "thread.color",
      "workspace.focusPrevious",
      "thread-action:tag",
      "thread.pin",
    ]);
  });
});

describe("palettePickCommandId", () => {
  const action = (value: string, fields: Partial<CommandPaletteActionItem> = {}) =>
    ({
      kind: "action",
      value,
      searchTerms: [],
      title: value,
      icon: null,
      run: async () => undefined,
      ...fields,
    }) satisfies CommandPaletteActionItem;
  const snoozeChoices = [
    action("thread-action:snooze:1h", { choiceOf: "thread.snooze" }),
    action("thread-action:snooze:tomorrow", { choiceOf: "thread.snooze" }),
  ];
  const snoozeMenu = {
    kind: "submenu" as const,
    value: "thread-action:snooze",
    searchTerms: [],
    title: "Snooze",
    icon: null,
    addonIcon: null,
    choiceOf: "thread.snooze",
    groups: [{ value: "thread-action:snooze", label: "Snooze", items: snoozeChoices }],
  } satisfies CommandPaletteSubmenuItem;

  it("counts a first-view pick as the command it runs or is a choice of", () => {
    expect([
      palettePickCommandId(snoozeMenu, null, null),
      palettePickCommandId(
        action("action:sidebar", { shortcutCommand: "sidebar.toggle" }),
        null,
        null,
      ),
    ]).toEqual(["thread.snooze", "sidebar.toggle"]);
  });

  it("does not count a row of the open submenu: the row or key that opened it did", () => {
    expect(palettePickCommandId(snoozeChoices[0]!, snoozeMenu.groups, null)).toBeNull();
  });

  it("counts a first-view row listed in a submenu because the submenu matched nothing", () => {
    expect(
      palettePickCommandId(
        action("action:sidebar", { shortcutCommand: "sidebar.toggle" }),
        snoozeMenu.groups,
        null,
      ),
    ).toBe("sidebar.toggle");
  });

  it("does not count a choice of the command whose key listed the choices", () => {
    expect([
      palettePickCommandId(snoozeMenu, null, "thread.snooze"),
      palettePickCommandId(snoozeChoices[1]!, null, "thread.snooze"),
      palettePickCommandId(
        action("action:sidebar", { shortcutCommand: "sidebar.toggle" }),
        null,
        "thread.snooze",
      ),
    ]).toEqual([null, null, "sidebar.toggle"]);
  });

  it("counts a submenu choice found from the first view as its submenu's command", () => {
    const themes = {
      kind: "submenu" as const,
      value: "action:change-theme",
      searchTerms: [],
      title: "Change theme",
      icon: null,
      addonIcon: null,
      shortcutCommand: "theme.select",
      groups: [
        {
          value: "themes",
          label: "Themes",
          items: [action("theme:palette:dawn", { title: "Dawn" })],
        },
      ],
    } satisfies CommandPaletteSubmenuItem;
    const forwards = {
      kind: "submenu" as const,
      value: "action:port-forwards",
      searchTerms: [],
      title: "Port forwards",
      icon: null,
      addonIcon: null,
      groups: [
        {
          value: "port-forward:1",
          label: "Ports",
          items: [action("port-forward:3000", { title: "3000" })],
        },
      ],
    } satisfies CommandPaletteSubmenuItem;
    // Project rows carry jump keys, which are not runs of a command.
    const newThreadIn = {
      kind: "submenu" as const,
      value: "action:new-thread-in",
      searchTerms: [],
      title: "New thread in...",
      icon: null,
      addonIcon: null,
      groups: [
        {
          value: "projects",
          label: "Projects",
          items: [
            action("new-thread-in:local:beta", { title: "Beta", shortcutCommand: "thread.jump.1" }),
            action("new-thread-in:no-project", {
              title: "No project",
              shortcutCommand: "chat.newWithoutProject",
            }),
          ],
        },
      ],
    } satisfies CommandPaletteSubmenuItem;
    const nested = [
      ...buildNestedSearchItems([themes], "change theme dawn"),
      ...buildNestedSearchItems([forwards], "port forwards 3000"),
      ...buildNestedSearchItems([snoozeMenu], "snooze 1h"),
      ...buildNestedSearchItems([newThreadIn], "new thread in beta"),
    ];

    expect(nested.map((item) => palettePickCommandId(item, null, null))).toEqual([
      "theme.select",
      "action:port-forwards",
      "thread.snooze",
      "thread.snooze",
      "action:new-thread-in",
      "chat.newWithoutProject",
    ]);
  });
});
