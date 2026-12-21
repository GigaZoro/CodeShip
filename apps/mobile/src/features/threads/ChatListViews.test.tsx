import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vite-plus/test";
import { ChatListViews, useChatListViews } from "./ChatListViews";
import { ThreadListAutomationRepairs } from "./ThreadListAutomationRepairs";
import { makeThreadShellFixture } from "../../test-fixtures";
import { EnvironmentId, ThreadId, RunId } from "@t3tools/contracts";

const connected = Atom.make<readonly EnvironmentId[]>([]);

const { childrenOnly, rename, remove } = vi.hoisted(() => ({
  childrenOnly: ({ children }: { children?: ReactNode }) => children,
  rename: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("react-native", () => ({
  View: childrenOnly,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress?: () => void }) =>
    onPress ? <button onClick={onPress}>{children}</button> : children,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { quietThreadShellsAtom: Atom.make((get) => get(quiet)) },
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: childrenOnly }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
  }: {
    children: ReactNode;
    actions: { id: string; attributes?: { disabled?: boolean }; subactions?: { id: string }[] }[];
    onPressAction: (e: { nativeEvent: { event: string } }) => void;
  }) => (
    <>
      {children}
      {actions.flatMap((action) =>
        (action.subactions ?? [action]).map(({ id }) => (
          <button
            key={id}
            disabled={action.attributes?.disabled}
            onClick={() => onPressAction({ nativeEvent: { event: id } })}
          >
            {id}
          </button>
        )),
      )}
    </>
  ),
}));
vi.mock("../../state/thread-folders", () => ({
  useThreadFolderNames: () => ["Empty", "QA: Past"],
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: Atom.make(new Map()) }));
vi.mock("../../state/manualSteps", () => ({ useManualSteps: () => ({ state: null }) }));
vi.mock("../../state/issues", () => {
  const empty = Atom.make(new Map());
  return { issueEnvironment: { workstreamLabels: () => empty } };
});
vi.mock("./useThreadFolderActions", () => ({
  threadFolderTargetsAtom: Atom.make((get) => get(connected)),
  useThreadFolderActions: () => ({ promptRenameFolder: rename, confirmDeleteFolder: remove }),
}));

it("opens and clears filtered history and manages hidden folders when a machine connects", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const element = document.createElement("div");
  const root = createRoot(element);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const openSettled = vi.fn();
  function Probe() {
    const [workstreams, set] = useState(false);
    const view = useChatListViews({
      threads: [],
      environmentId: null,
      projectRefs: null,
      workstreams,
      searching: false,
      hiddenTaskThreadKeys: new Set(),
      now: "2026-01-01T00:00:00.000Z",
    });
    return (
      <>
        <ChatListViews
          view={view}
          workstreams={workstreams}
          toggleWorkstreams={() => set(!workstreams)}
          openSettled={openSettled}
        />
        <output>
          {view.layout.settledFolder ?? "all"}/{view.layout.workstreamLabels ? "grouped" : "flat"}
        </output>
      </>
    );
  }
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
    ),
  );
  const read = () => element.querySelector("output")?.textContent;
  const button = (id: string) =>
    Array.from(element.querySelectorAll("button")).find((item) => item.textContent === id)!;
  const click = (id: string) => act(() => button(id).click());
  expect(button("rename:qa: past").disabled).toBe(true);
  click("filter:qa: past");
  expect(read()).toBe("qa: past/flat");
  click("streams");
  expect(read()).toBe("qa: past/grouped");
  click("all");
  click("streams");
  expect(read()).toBe("all/flat");
  expect(openSettled).toHaveBeenCalledTimes(2);
  await act(async () => registry.set(connected, [EnvironmentId.make("connected")]));
  click("rename:qa: past");
  click("delete:empty");
  expect(rename).toHaveBeenCalledWith("QA: Past");
  expect(remove).toHaveBeenCalledWith("Empty");
});

const quiet = Atom.make<readonly ReturnType<typeof makeThreadShellFixture>[]>([]);

it("opens a persistent repair on the reporting machine and drops it when the run changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const element = document.createElement("div");
  const root = createRoot(element);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const onSelectThread = vi.fn();
  const since = "2026-01-01T10:00:00.000Z";
  const runId = RunId.make("last");
  const chat = makeThreadShellFixture({
    createdBy: "agent",
    id: ThreadId.make("checkout"),
    title: "Verify delivery",
    worktreePath: "/private/checkout",
    runtime: null,
    latestRun: {
      runId,
      status: "completed",
      requestedAt: since,
      startedAt: since,
      completedAt: since,
      assistantMessageId: null,
    },
  });
  const other = { ...chat, environmentId: EnvironmentId.make("elsewhere"), title: "Other machine" };
  registry.set(quiet, [other, chat]);
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <ThreadListAutomationRepairs
          observations={[
            {
              environmentId: chat.environmentId,
              threadId: chat.id,
              runId,
              reason: "unlanded",
              causeKey: "unlanded",
              passes: 2,
              since,
            },
          ]}
          nowMs={Date.parse(since)}
          onSelectThread={onSelectThread}
        />
      </RegistryContext.Provider>,
    ),
  );
  const buttons = () => element.querySelectorAll("button");
  expect(buttons()).toHaveLength(1);
  act(() => buttons()[0]!.click());
  expect(buttons()[1]?.textContent).toContain("Unmerged changes");
  act(() => buttons()[1]!.click());
  expect(buttons()).toHaveLength(3);
  expect(buttons()[2]?.textContent).toBe(chat.title);
  expect(element.textContent).not.toContain(chat.worktreePath);
  act(() => buttons()[2]!.click());
  expect(onSelectThread).toHaveBeenCalledExactlyOnceWith(chat);
  await act(async () =>
    registry.set(quiet, [
      other,
      { ...chat, latestRun: { ...chat.latestRun!, runId: RunId.make("newer") } },
    ]),
  );
  expect(buttons()).toHaveLength(0);
});
