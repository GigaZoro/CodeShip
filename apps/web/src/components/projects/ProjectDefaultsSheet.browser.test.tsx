import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import type { EnvironmentPresentation } from "../../state/environments";

const environmentId = EnvironmentId.make("defaults-sheet");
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
  cwd: "/workspace/defaults",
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
    lastSeenAt: null,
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
  },
];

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
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([environmentId]),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () => new Map([[environmentId, config]]),
}));

import { useNavigate, useSearch } from "@tanstack/react-router";
import { ProjectDefaultsSheet } from "./ProjectDefaultsSheet";

// As on /projects: the address, not a prop, decides whether the sheet is open.
function AddressDrivenSheet() {
  const defaults = useSearch({ strict: false, select: (search) => search.defaults === true });
  const navigate = useNavigate();
  return (
    <ProjectDefaultsSheet
      open={defaults}
      onClose={() => void navigate({ to: "/projects", search: {} })}
    />
  );
}

it("holds the new-project and agent-conversation sections in one named dialog", async () => {
  const onClose = vi.fn();
  await using _screen = await render(<ProjectDefaultsSheet open onClose={onClose} />, {
    router: "/projects",
  });

  const dialog = page.getByRole("dialog", { name: "Project defaults" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("New projects", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Claude Code and Codex")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("stays open and keeps the row focused after a settings search result clears its hash", async () => {
  await using screen = await render(<AddressDrivenSheet />, {
    router: "/projects?defaults=true#add-project-starts-in",
  });

  const dialog = page.getByRole("dialog", { name: "Project defaults" });
  await expect.element(dialog).toBeVisible();
  await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe(""));

  expect(screen.router?.state.location.search).toEqual({ defaults: true });
  await expect.element(dialog).toBeVisible();
  const row = document.getElementById("add-project-starts-in")!;
  expect(row.contains(document.activeElement)).toBe(true);
});
