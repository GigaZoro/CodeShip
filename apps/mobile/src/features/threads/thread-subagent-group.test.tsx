import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Children = { children?: ReactNode };
type IconProps = { name?: string; provider?: string };

vi.mock("react-native", () => ({
  View: ({ children }: Children) => children,
  Pressable: ({ children, accessibilityLabel }: Children & { accessibilityLabel?: string }) => (
    <button aria-label={accessibilityLabel}>{children}</button>
  ),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => undefined }));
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
vi.mock("../../state/entities", () => ({ useServerConfigs: () => new Map() }));
vi.mock("../../state/linkedThread", () => ({ useLinkedThreadReach: () => ({}) }));
vi.mock("./SubagentRow", () => ({ SubagentRow: () => null }));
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

it.each([
  { members: [command, command], label: "2 commands, 2 failed", icons: ["terminal", "terminal"] },
  { members: [command, agent], label: "2 tasks, 2 failed", icons: ["terminal", "codex"] },
  { members: [agent, agent], label: "2 subagents, 2 failed", icons: ["codex", "codex"] },
])("heads a group with $label", ({ members, label, icons }) => {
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
  const shown = [...container.querySelectorAll("[data-icon]")].map((icon) =>
    icon.getAttribute("data-icon"),
  );
  expect(container.querySelector("button")?.getAttribute("aria-label")).toBe(label);
  expect(shown).toEqual([...icons, "chevron.down"]);
  act(() => root.unmount());
});
