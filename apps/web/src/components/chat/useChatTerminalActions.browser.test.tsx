import { useState } from "react";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectScript,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { useChatTerminalActions, type TerminalLaunchContext } from "./useChatTerminalActions";

const fixture = vi.hoisted(() => ({
  allowed: new Set<string>(),
  sessions: [] as [] | null,
  open: (): Promise<unknown> => Promise.resolve(),
  opened: [] as string[],
  writes: [] as string[],
  closed: [] as string[],
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (environmentId: string) => fixture.allowed.has(environmentId),
}));
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: (ref: ScopedThreadRef | null) =>
    ref && { ...ref, projectId: "project", worktreePath: null },
  useProject: () => ({ workspaceRoot: "/workspace" }),
}));
vi.mock("../../lib/terminalCloseConfirm", () => ({ confirmTerminalClose: async () => true }));
vi.mock("../../state/terminalSessions", () => ({
  useKnownTerminalSessions: () => fixture.sessions,
}));
// The commands are replaced below; importing their runtime would connect a client.
vi.mock("../../state/terminal", () => ({ terminalEnvironment: {} }));
vi.mock("../../state/preview", () => ({ previewEnvironment: {} }));
vi.mock("../../browser/openFileInPreview", () => ({ openUrlInPreview: () => {} }));
vi.mock("../../browser/previewRuntime", () => ({ isPreviewAvailableFor: () => false }));
vi.mock("../../browser/browserTargetResolver", () => ({ resolveDiscoveredServerUrl: () => "" }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (_command: unknown, label: unknown) =>
    async (request: {
      environmentId: string;
      input: { threadId: string; terminalId: string; data?: string };
    }) => {
      const terminal = `${request.environmentId}/${request.input.threadId}/${request.input.terminalId}`;
      if (label === "terminal open") {
        fixture.opened.push(terminal);
        await fixture.open();
      }
      if (label === "terminal close") fixture.closed.push(terminal);
      if (label === "terminal write") fixture.writes.push(`${terminal}: ${request.input.data}`);
      return AsyncResult.success(undefined);
    },
}));

const chatA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("machine-a"),
  threadId: ThreadId.make("chat-a"),
};
const chatB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("machine-b"),
  threadId: ThreadId.make("chat-b"),
};
const script: ProjectScript = {
  id: "dev",
  name: "Dev server",
  command: "npm run dev",
  icon: "play",
  runOnWorktreeCreate: false,
};

const drawer = (ref: ScopedThreadRef) =>
  selectThreadTerminalUiState(useTerminalUiStateStore.getState().terminalUiStateByThreadKey, ref);
const panelTerminalIds = (ref: ScopedThreadRef) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces.flatMap(
    (surface) => (surface.kind === "terminal" ? surface.terminalIds : []),
  );
const TERMINAL_COMMANDS = [
  "terminal.new",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.close",
] as const;

function setup() {
  fixture.allowed = new Set([chatA.environmentId, chatB.environmentId]);
  fixture.sessions = [];
  fixture.open = () => Promise.resolve();
  fixture.opened = [];
  fixture.writes = [];
  fixture.closed = [];
  useRightPanelStore.setState({ byThreadKey: {} });
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    serverObservationsByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  const errors: string[] = [];

  // Like the chat view, one instance is reused when another chat opens.
  function Chat({ chat }: { chat: ScopedThreadRef }) {
    const [, setLaunchContext] = useState<TerminalLaunchContext | null>(null);
    const terminalUiState = useTerminalUiStateStore((state) =>
      selectThreadTerminalUiState(state.terminalUiStateByThreadKey, chat),
    );
    const { runProjectScriptStable, runShellCommandStable, shortcuts } = useChatTerminalActions({
      environmentId: chat.environmentId,
      composerRef: { current: null },
      terminalUiState,
      activeThread: { id: chat.threadId, worktreePath: null } as never,
      activeThreadId: chat.threadId,
      activeThreadRef: chat,
      activeProject: { id: ProjectId.make("project"), workspaceRoot: "/workspace" } as never,
      activeRightPanelSurface: null,
      runningTerminalIds: [],
      activeServerOrderedTerminalIds: [],
      activeTerminalLabelsById: new Map(),
      panelTerminalIds: new Set(panelTerminalIds(chat)),
      canReuseTerminal: true,
      gitCwd: null,
      setTerminalUiLaunchContext: setLaunchContext,
      setThreadError: (threadId, error) =>
        errors.push(`${scopedThreadKey(chat)} ${threadId}: ${error}`),
    });
    return (
      <>
        <button onClick={() => void runProjectScriptStable(script)}>Run script</button>
        <button onClick={() => runShellCommandStable("npm test")}>Run command</button>
        {TERMINAL_COMMANDS.map((command) => (
          <button
            key={command}
            onClick={() =>
              shortcuts[command]({ event: new KeyboardEvent("keydown"), terminalFocusOwner: null })
            }
          >
            {command}
          </button>
        ))}
      </>
    );
  }
  return { Chat, errors };
}

it.each([
  { action: "Run script", input: " npm run dev\r" },
  { action: "Run command", input: "npm test\r" },
])(
  "$action types into the chat it was started in after another chat opens",
  async ({ action, input }) => {
    const { Chat } = setup();
    const opening = Promise.withResolvers<void>();
    fixture.open = () => opening.promise;
    useTerminalUiStateStore.getState().newTerminal(chatB, "term-1");
    await using screen = await render(<Chat chat={chatA} />);
    await screen.getByRole("button", { name: action }).click();
    expect(fixture.opened).toEqual(["machine-a/chat-a/term-1"]);

    await screen.rerender(<Chat chat={chatB} />);
    await act(() => opening.resolve());

    expect(fixture.writes).toEqual([`machine-a/chat-a/term-1: ${input}`]);
    expect(drawer(chatA).terminalIds).toEqual(["term-1"]);
  },
);

it("reports a script its chat may no longer type and types it nowhere", async () => {
  const { Chat, errors } = setup();
  const opening = Promise.withResolvers<void>();
  fixture.open = () => opening.promise;
  await using screen = await render(<Chat chat={chatA} />);
  await screen.getByRole("button", { name: "Run script" }).click();

  await screen.rerender(<Chat chat={chatB} />);
  fixture.allowed.delete(chatA.environmentId);
  await act(() => opening.resolve());

  const refusal =
    "machine-a:chat-a chat-a: Pair this client again with permission to run terminal commands.";
  expect(errors).toEqual([refusal]);

  await screen.rerender(<Chat chat={chatA} />);
  await screen.getByRole("button", { name: "Run command" }).click();
  expect(errors).toEqual([refusal, refusal]);
  expect(fixture.opened).toEqual(["machine-a/chat-a/term-1"]);
  expect(fixture.writes).toEqual([]);
});

const openingCommands = ["terminal.new", "terminal.split", "terminal.splitVertical"] as const;

it.each(openingCommands)(
  "%s from the message box opens one terminal beside the panel's",
  async (command) => {
    const { Chat } = setup();
    useRightPanelStore.getState().openTerminal(chatA, "term-1");
    await using screen = await render(<Chat chat={chatA} />);
    await screen.getByRole("button", { name: command, exact: true }).click();
    expect(drawer(chatA)).toMatchObject({ terminalOpen: true, terminalIds: ["term-2"] });
    expect(fixture.opened).toEqual(["machine-a/chat-a/term-2"]);

    await screen.getByRole("button", { name: "terminal.close" }).click();
    await vi.waitFor(() => expect(fixture.closed).toEqual(["machine-a/chat-a/term-2"]));
    expect(drawer(chatA).terminalIds).toEqual([]);
    expect(panelTerminalIds(chatA)).toEqual(["term-1"]);
  },
);

it.each(openingCommands)(
  "%s opens a single terminal before the server lists the chat's terminals",
  async (command) => {
    const { Chat } = setup();
    fixture.sessions = null;
    await using screen = await render(<Chat chat={chatA} />);
    await screen.getByRole("button", { name: command, exact: true }).click();
    const { terminalOpen, terminalIds } = drawer(chatA);
    expect(terminalOpen).toBe(true);
    expect(terminalIds).toHaveLength(1);
    expect(fixture.opened).toEqual([`machine-a/chat-a/${terminalIds[0]}`]);
  },
);

it.each([
  { command: "terminal.new", held: ["term-1"], shown: ["term-1", "term-2"] },
  { command: "terminal.split", held: ["term-1"], shown: ["term-1", "term-2"] },
  // A full group takes no further split, so the drawer only shows again.
  {
    command: "terminal.split",
    held: ["term-1", "term-2", "term-3", "term-4"],
    shown: ["term-1", "term-2", "term-3", "term-4"],
  },
])("$command opens a closed drawer that holds $held", async ({ command, held, shown }) => {
  const { Chat } = setup();
  const store = useTerminalUiStateStore.getState();
  for (const terminalId of held) store.splitTerminal(chatA, terminalId);
  store.setTerminalOpen(chatA, false);
  await using screen = await render(<Chat chat={chatA} />);
  await screen.getByRole("button", { name: command, exact: true }).click();
  expect(drawer(chatA)).toMatchObject({ terminalOpen: true, terminalIds: shown });
});
