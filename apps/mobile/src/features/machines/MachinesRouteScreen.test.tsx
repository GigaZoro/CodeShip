import type { DatabaseStorageStatus, HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ViewProps } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { MachinesRouteScreen } from "./MachinesRouteScreen";

const { Contents, databases, snapshot } = vi.hoisted(() => ({
  databases: [] as Array<{ readonly status: DatabaseStorageStatus }>,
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
  environmentPresentations: {
    presentationAtom: () => ({
      serverConfig: {
        environment: { platform: {}, capabilities: { databaseStorage: true } },
      },
    }),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    liveHostResources: () => AsyncResult.success(snapshot),
    databaseStorageStatuses: () => databases,
  },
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

function withScreen(check: (container: HTMLElement) => void) {
  const react = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = react.IS_REACT_ACT_ENVIRONMENT;
  react.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<MachinesRouteScreen />));
    check(container);
  } finally {
    act(() => root.unmount());
    if (previous === undefined) delete react.IS_REACT_ACT_ENVIRONMENT;
    else react.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

it.each([
  { label: "CPU", value: 85, cue: "Warning", severity: "warning" },
  { label: "Disk", value: 96, cue: "Critical", severity: "critical level" },
])("shows and announces $label severity", ({ label, value, cue, severity }) => {
  withScreen((container) => {
    const meter = container.querySelector(`[role="progressbar"][aria-label="${label}"]`);
    expect(meter?.getAttribute("aria-valuenow")).toBe(String(value));
    expect.soft(meter?.parentElement?.textContent).toContain(`${value}% · ${cue}`);
    expect.soft(meter?.getAttribute("aria-valuetext")).toBe(`${value}%, ${severity}`);
  });
});

it("says that the database could soon fill the disk", () => {
  databases.push({
    status: {
      databaseBytes: 36 * 1024 ** 3,
      reclaimableBytes: 0,
      fragmentedBytes: 0,
      incrementalVacuumEnabled: true,
      compactCommand: "t3 doctor",
      dailyGrowthBytes: 5 * 1024 ** 3,
      growthWarning: { startedAt: 1, daysLeft: 4 },
    },
  });
  withScreen((container) => {
    expect(container.textContent).toContain(
      "Database 36.0 GB · Grows 5.00 GB a day · Disk could be full in about 4 days",
    );
  });
});
