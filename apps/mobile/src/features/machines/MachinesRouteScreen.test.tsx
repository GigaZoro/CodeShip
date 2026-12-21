import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ViewProps } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { MachinesRouteScreen } from "./MachinesRouteScreen";

const { Contents, snapshot } = vi.hoisted(() => ({
  Contents: ({ children }: { children?: ReactNode }) => <>{children}</>,
  snapshot: {
    sampledAt: 0,
    cpuCount: 4,
    cpuUtilization: 0.85,
    totalMemoryBytes: 0,
    availableMemoryBytes: 0,
    disk: { totalBytes: 100, availableBytes: 4 },
  } satisfies HostResourcesSnapshot,
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  View: ({ accessibilityLabel, accessibilityRole, accessibilityValue, children }: ViewProps) => (
    <div
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-valuenow={accessibilityValue?.now}
      aria-valuetext={accessibilityValue?.text}
    >
      {children}
    </div>
  ),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Contents }));
vi.mock("../settings/components/SettingsScreen", () => ({ SettingsScreen: Contents }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => null },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { liveHostResources: () => AsyncResult.success(snapshot) },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/proofKeyRecovery", () => ({
  usePairAgain: () => vi.fn(),
  usePairingAgain: () => false,
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceEnvironments: () => [
    {
      environmentId: "test-machine",
      environmentLabel: "Test machine",
      isEnabled: true,
      connectionState: "connected",
      lastSeenAt: null,
    },
  ],
}));

it.each([
  { label: "CPU", value: 85, cue: "Warning", severity: "warning" },
  { label: "Disk", value: 96, cue: "Critical", severity: "critical level" },
])("shows and announces $label severity", ({ label, value, cue, severity }) => {
  const react = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = react.IS_REACT_ACT_ENVIRONMENT;
  react.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<MachinesRouteScreen />));
    const meter = container.querySelector(`[role="progressbar"][aria-label="${label}"]`);
    expect(meter?.getAttribute("aria-valuenow")).toBe(String(value));
    expect.soft(meter?.parentElement?.textContent).toContain(`${value}% · ${cue}`);
    expect.soft(meter?.getAttribute("aria-valuetext")).toBe(`${value}%, ${severity}`);
  } finally {
    act(() => root.unmount());
    if (previous === undefined) delete react.IS_REACT_ACT_ENVIRONMENT;
    else react.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
