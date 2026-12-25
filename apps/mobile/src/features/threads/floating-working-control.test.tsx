import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts";
import {
  deriveThreadTurnSubagents,
  resolveSubagentPillSegment,
} from "@t3tools/client-runtime/state/thread-subagents";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type Children = { children?: ReactNode };
type PressableProps = Children & {
  accessibilityLabel?: string;
  accessibilityHint?: string;
  onPress?: () => void;
  onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  style?: { maxWidth: number };
};

const WINDOW_WIDTH = 390;
const MEASURED_BUTTON_WIDTH = 160;

vi.mock("react-native", () => ({
  Pressable: (props: PressableProps) => {
    useEffect(() => {
      props.onLayout?.({ nativeEvent: { layout: { width: MEASURED_BUTTON_WIDTH } } });
    });
    return (
      <button
        aria-label={props.accessibilityLabel}
        aria-description={props.accessibilityHint}
        onClick={props.onPress}
        style={props.style}
      >
        {props.children}
      </button>
    );
  },
  View: ({ children }: Children) => children,
  useWindowDimensions: () => ({ width: WINDOW_WIDTH, height: 844 }),
}));
vi.mock("react-native-reanimated", () => {
  const animation = { duration: () => animation, delay: () => animation, reduceMotion: () => null };
  return {
    default: {
      View: ({ children }: Children) => children,
      createAnimatedComponent: (component: unknown) => component,
    },
    Easing: { out: () => null, cubic: null },
    FadeIn: animation,
    FadeOut: animation,
    ReduceMotion: {},
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: (value: unknown) => ({ value, set: () => {} }),
    withTiming: (value: unknown) => value,
  };
});
vi.mock("expo-glass-effect", () => ({ GlassContainer: () => null, GlassView: () => null }));
vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: ({ children }: Children) => children }));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-icon={name} />,
}));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../browser/browser-preview-button", () => ({ BrowserPreviewButton: () => null }));
vi.mock("../devices/device-preview-button", () => ({ DevicePreviewButton: () => null }));
vi.mock("./thread-work-log", () => ({ ShimmeringWorkContent: () => null }));

import { FloatingWorkingControl } from "./floating-working-control";

const agent = { origin: "app_owned", childThreadId: "child" };
const command = {
  origin: "app_owned",
  childThreadId: null,
  command: { command: "vp test run", cwd: "/repo", logPath: "/logs/test", timeoutMinutes: 5 },
};

function renderControl(
  tasks: ReadonlyArray<object>,
  statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>,
  queuedCount = 0,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onOpenAgents = vi.fn();
  const turn = deriveThreadTurnSubagents({
    runs: [],
    subagents: tasks.map((task, index) => ({
      ...task,
      id: `task-${index}`,
      runId: null,
      status: statuses[index],
      startedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-24T10:00:00.000Z"),
    })) as never,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <FloatingWorkingControl
        colorScheme="light"
        status={null}
        devicePreview={null}
        browserPreview={null}
        showScrollToEnd={false}
        onScrollToEnd={() => {}}
        agents={resolveSubagentPillSegment(turn)}
        onOpenAgents={onOpenAgents}
        queuedCount={queuedCount}
        onOpenQueue={() => {}}
      />,
    ),
  );
  onTestFinished(() => act(() => root.unmount()));
  return { button: container.querySelector("button")!, onOpenAgents };
}

it.each([
  { name: "agents", tasks: [agent, agent, agent], icon: "person.2", hint: "subagents" },
  { name: "commands", tasks: [command, command, command], icon: "terminal", hint: "commands" },
  { name: "tasks", tasks: [command, agent, command], icon: "person.2", hint: "tasks" },
])("opens the turn's $name and says how many finished and failed", (expected) => {
  const { button, onOpenAgents } = renderControl(expected.tasks, ["failed", "completed", "failed"]);

  expect(button.textContent).toBe("1 done · 2 failed");
  expect(button.getAttribute("aria-label")).toBe(`Open ${expected.name}, 1 done · 2 failed`);
  expect(button.getAttribute("aria-description")).toBe(`Opens this turn's ${expected.hint}`);
  expect(button.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(expected.icon);

  act(() => button.click());
  expect(onOpenAgents).toHaveBeenCalledOnce();
});

it("counts the commands still running", () => {
  const { button } = renderControl([command, command], ["running", "failed"]);

  expect(button.textContent).toBe("1/2");
  expect(button.getAttribute("aria-label")).toBe("Open commands, 1 of 2 commands running");
});

it("leaves the queue button its room", () => {
  const { button } = renderControl([command, command], ["completed", "failed"], 1);

  expect(Number.parseFloat(button.style.maxWidth)).toBeLessThanOrEqual(
    WINDOW_WIDTH - MEASURED_BUTTON_WIDTH,
  );
});
