import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createContext, useContext } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";

const environmentId = EnvironmentId.make("browser-settings");
const writableEnvironments = new Set([environmentId]);
const WriteAccess = createContext<ReadonlySet<EnvironmentId>>(writableEnvironments);
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/browser",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Desk",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
    lastSeenAt: null,
  },
];
const projects: Project[] = [
  {
    id: ProjectId.make("browser-project"),
    environmentId,
    title: "Browser project",
    workspaceRoot: "/workspace/browser",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

const deviceTools = vi.hoisted(() => ({ inspectable: false, list: vi.fn() }));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  const { deviceEnvironment } = await import("../../state/device");
  return {
    ...actual,
    useAtomCommand: ((command: never, options: never) => {
      const run = actual.useAtomCommand(command, options);
      return command === deviceEnvironment.list ? deviceTools.list : run;
    }) as never,
  };
});
// Profiles, link target and the advanced rows only work in the desktop app.
vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (id) => {
    const allowed = useContext(WriteAccess);
    return id !== null && allowed.has(id);
  },
  useEnvironmentsWithScope: () => useContext(WriteAccess),
}));
vi.mock(import("../../state/device"), async (original) => ({
  ...(await original()),
  useDeviceState: () => ({
    loaded: true,
    error: null,
    refresh: () => {},
    state: {
      hosts: [],
      hostStatus: "disabled" as const,
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: false,
      agentAccessEnabled: false,
      supportsToolInspection: deviceTools.inspectable,
      hubBasePath: "/api/device-hub",
      revision: 0,
    },
  }),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () => new Map([[environmentId, config]]),
}));

import { BrowserSettingsPanel } from "./IntegrationsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});
const isInert = (element: Element) => element.closest("[inert]") !== null;

it.each([
  { scope: "a project", search: { project: group!.projectKey } },
  {
    scope: "a checkout",
    search: { project: group!.projectKey, checkout: group!.memberProjects[0]!.physicalProjectKey },
  },
])("shows device preferences read-only for $scope", async ({ search }) => {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch(
    { browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }] },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={search} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  for (const name of ["Search engine", "Open links in"]) {
    expect(isInert(screen.getByRole("combobox", { name }).element())).toBe(true);
  }
  expect(isInert(screen.getByRole("switch", { name: "Agent browser access" }).element())).toBe(
    false,
  );
  // Profiles save for this device in every scope, but the default profile is a device preference.
  await expect.element(screen.getByRole("button", { name: "Add profile" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Work options" }));
  await expect
    .element(page.getByRole("menuitem", { name: "Set as default" }))
    .toHaveAttribute("aria-disabled", "true");
});

it("guides setup without enabling devices or escalating read-only terminal access", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );
  const terminal = screen.getByRole("combobox", { name: "Agent terminal access" });
  await expect.element(terminal).toHaveTextContent("Read output");
  await terminal.click();
  await expect.element(page.getByRole("option", { name: "Read and run commands" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(terminal).toHaveTextContent("Read output");

  const hub = screen.getByRole("switch", { name: "Device hub" });
  const access = screen.getByRole("switch", { name: "Agent device access" });
  await expect.element(access).toBeDisabled();
  await screen.getByRole("button", { name: "Go to device hub" }).click();
  expect(hub.element().closest('[data-slot="settings-row"]')).toBe(document.activeElement);
  await expect.element(hub).not.toBeChecked();
  await expect.element(access).not.toBeChecked();
});

it("keeps the keyboard on Check versions while the check runs", async () => {
  using cleanup = new DisposableStack();
  const checked = Promise.withResolvers<void>();
  deviceTools.inspectable = true;
  deviceTools.list.mockReturnValue(checked.promise);
  cleanup.defer(() => {
    deviceTools.inspectable = false;
    deviceTools.list.mockReset();
  });
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );
  await screen.getByRole("button", { name: "Device hub: version unknown. Show details" }).click();
  const check = page.getByRole("button", { name: "Check versions" });
  (check.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const checking = page.getByRole("button", { name: "Checking…" });
  await expect.element(checking).toHaveAttribute("aria-disabled", "true");
  await expect.element(checking).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(deviceTools.list).toHaveBeenCalledOnce();
  checked.resolve();
  await expect.element(check).toHaveFocus();
});

it("explains a revoked terminal setting while the other machine stays writable", async () => {
  await ensureClientSettingsHydrated();
  const laptop = EnvironmentId.make("browser-laptop");
  const panel = (writable: ReadonlySet<EnvironmentId>, machine?: string) => (
    <WriteAccess value={writable}>
      <SettingsScopeProvider key={machine ?? "all"} search={{ machine }} onChange={() => {}}>
        <BrowserSettingsPanel />
      </SettingsScopeProvider>
    </WriteAccess>
  );
  environments.push({
    ...environments[0]!,
    environmentId: laptop,
    label: "Laptop",
    serverConfig: {
      ...config,
      environment: { ...config.environment, environmentId: laptop, label: "Laptop" },
      settings: { ...config.settings, agentTerminalAccess: "read-write" },
    },
  });
  try {
    await using screen = await render(panel(new Set([environmentId, laptop])), {
      router: "/settings/browser",
    });
    const terminal = screen.getByLabelText("Agent terminal access", { exact: true });
    await expect.element(terminal).toHaveTextContent("Mixed");
    expect(isInert(terminal.element())).toBe(false);

    await screen.rerender(panel(writableEnvironments));
    expect(isInert(terminal.element())).toBe(true);
    expect(terminal.element().closest('[data-slot="settings-row"]')?.textContent).toContain(
      "This connection lacks permission to change settings on Laptop.",
    );

    await screen.rerender(panel(writableEnvironments, environmentId));
    expect(isInert(terminal.element())).toBe(false);
    await expect.element(terminal).toHaveTextContent("Read output");
  } finally {
    environments.pop();
  }
});

it("saves a typed default viewport size on Enter", async () => {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch(
    { browserDefaultViewport: { _tag: "freeform", width: 1280, height: 800 } },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  await userEvent.click(screen.getByRole("button", { name: "Advanced" }));
  const width = screen.getByRole("textbox", { name: "Default viewport width" });
  await userEvent.clear(width);
  await userEvent.type(width, "1440");
  await userEvent.keyboard("{Enter}");
  await expect.element(width).toHaveFocus();
  expect(getClientSettings().browserDefaultViewport).toEqual({
    _tag: "freeform",
    width: 1440,
    height: 800,
  });
});
