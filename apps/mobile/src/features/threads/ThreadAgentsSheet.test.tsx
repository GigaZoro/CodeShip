import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type Children = { children?: ReactNode };
type RowProps = Children & { accessibilityHint?: string };

const turn = vi.hoisted(() => ({ subagents: [] as ReadonlyArray<unknown> }));

vi.mock("react-native", () => ({
  Pressable: ({ children }: Children) => children,
  ScrollView: ({ children }: Children) => children,
  View: ({ children, accessibilityHint }: RowProps) =>
    accessibilityHint === undefined ? (
      children
    ) : (
      <p aria-description={accessibilityHint}>{children}</p>
    ),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => turn }));
vi.mock("@react-navigation/native", () => ({ StackActions: {}, useNavigation: () => ({}) }));
vi.mock("expo-haptics", () => ({}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: ({ children }: Children) => children }));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: Children) => children,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { turnSubagentsAtom: () => null },
}));
vi.mock("../../state/linkedThread", () => ({
  useLinkedThreadReach: () => ({ ownConnection: () => false, isLinked: () => false }),
}));
vi.mock("./SubagentRow", () => ({ SubagentRow: () => null }));
vi.mock("./SubagentStopButton", () => ({ SubagentStopButton: () => null }));
vi.mock("./ThreadWorkflowGroup", () => ({ ThreadWorkflowGroup: () => null }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => () => false }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThreadRead: () => () => {} }));

import { ThreadAgentsSheet } from "./ThreadAgentsSheet";

const agent = {
  threadId: "thread",
  origin: "app_owned",
  driver: "codex",
  childThreadId: null,
  prompt: "vp test run",
  title: "Unit tests",
  status: "failed",
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe("2026-12-23T10:00:00.000Z"),
};
const command = {
  ...agent,
  command: { command: "vp test run", cwd: "/repo", logPath: "/logs/test", timeoutMinutes: 5 },
};
const providerManaged = "Provider-managed agent. Its work appears in the transcript.";

it.each([
  { subagents: [command, command], title: "Commands", hints: [] },
  { subagents: [command, agent], title: "Tasks", hints: [providerManaged] },
  { subagents: [agent, agent], title: "Agents", hints: [providerManaged, providerManaged] },
])("titles the sheet $title and hints only where a row needs it", ({ subagents, title, hints }) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  turn.subagents = subagents.map((subagent, index) => ({ ...subagent, id: `task-${index}` }));
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <ThreadAgentsSheet
        route={{ params: { environmentId: "environment", threadId: "thread" } } as never}
      />,
    ),
  );
  onTestFinished(() => act(() => root.unmount()));
  expect(container.querySelector("h1")?.textContent).toBe(title);
  expect(
    [...container.querySelectorAll("p")].map((row) => row.getAttribute("aria-description")),
  ).toEqual(hints);
});
