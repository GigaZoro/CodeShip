import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";

type Children = { children?: ReactNode };
type IconProps = { name?: string; provider?: string };
type PressableProps = Children & { accessibilityLabel?: string; accessibilityHint?: string };

const live = vi.hoisted(() => ({ subagents: [] as ReadonlyArray<unknown> }));
beforeEach(() => {
  live.subagents = [];
});

vi.mock("react-native", () => ({
  View: ({ children }: Children) => children,
  Pressable: ({ children, accessibilityLabel, accessibilityHint }: PressableProps) => (
    <button aria-label={accessibilityLabel} aria-description={accessibilityHint}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, select?: (thread: unknown) => unknown) =>
    select?.({ projection: { subagents: live.subagents } }),
}));
vi.mock("@react-navigation/native", () => ({ StackActions: {}, useNavigation: () => ({}) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: ({ children }: Children) => children }));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: IconProps) => <i data-icon={name} />,
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: ({ provider }: IconProps) => <i data-icon={provider} />,
  ProviderInstanceIcon: ({ provider }: IconProps) => <i data-icon={provider} />,
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { configValueAtom: () => null } }));
vi.mock("../../state/threads", () => ({ environmentThreadDetails: { threadAtom: () => null } }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useProject: () => null,
  useServerConfigs: () => new Map(),
  useThreadShell: () => null,
}));
vi.mock("../../state/linkedThread", () => ({ useLinkedThreadReach: () => ({}) }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./work-log-layout", () => ({ WorkLogBlock: ({ children }: Children) => children }));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => () => false }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThreadRead: () => () => {} }));

import { ThreadSubagentGroup } from "./thread-subagent-group";

const agent = {
  type: "subagent",
  threadId: "thread",
  origin: "app_owned",
  driver: "codex",
  providerInstanceId: "codex",
  childThreadId: "child",
  status: "failed",
  startedAt: null,
  completedAt: null,
};
const command = {
  ...agent,
  childThreadId: null,
  command: { command: "vp test run", cwd: "/repo", logPath: "/logs/test", timeoutMinutes: 5 },
};

function renderGroup(members: ReadonlyArray<object>) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const activities = members.map((member, index) => ({
    projectedItem: { item: { ...member, id: `item-${index}`, subagentId: `task-${index}` } },
  }));
  act(() =>
    root.render(
      <ThreadSubagentGroup
        activities={activities as never}
        environmentId={"environment" as never}
        anchorKey="group"
        expandedRows={{}}
        iconSubtleColor="gray"
        onToggleRow={() => {}}
      />,
    ),
  );
  onTestFinished(() => act(() => root.unmount()));
  return {
    text: container.textContent,
    button: container.querySelector("button"),
    icons: [...container.querySelectorAll("[data-icon]")].map((icon) =>
      icon.getAttribute("data-icon"),
    ),
  };
}

it.each([
  { members: [command, command], label: "2 commands, 2 failed", icons: ["terminal", "terminal"] },
  { members: [command, agent], label: "2 tasks, 2 failed", icons: ["terminal", "codex"] },
  { members: [agent, agent], label: "2 subagents, 2 failed", icons: ["codex", "codex"] },
])("heads a group with $label", ({ members, label, icons }) => {
  const group = renderGroup(members);
  expect(group.button?.getAttribute("aria-label")).toBe(label);
  expect(group.icons).toEqual([...icons, "chevron.down"]);
});

it("names a failed command in its row, without a hint that repeats the row", () => {
  const row = renderGroup([{ ...command, title: "Unit tests", result: "Exited with code 1." }]);
  expect(row.text).toContain("Command failed");
  expect(row.text).toContain("Background command");
  expect(row.text).toContain("Exited with code 1.");
  expect(row.button?.hasAttribute("aria-description")).toBe(false);
});

it("takes the command from the live task when the timeline item has none", () => {
  live.subagents = [{ ...command, id: "task-0" }];
  const row = renderGroup([{ ...agent, childThreadId: null, title: "Unit tests" }]);
  expect(row.text).toContain("Command failed");
});
