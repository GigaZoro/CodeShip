import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  EnvironmentId,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

const testState = vi.hoisted(() => ({
  isSignedIn: false as boolean | undefined,
  linkData: null as EnvironmentCloudLinkStateResult | null,
  reconcileCloudState: vi.fn<() => Promise<boolean>>(),
  openAuthPrompt: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
}));
vi.mock(import("~/cloud/useCloudLinkController"), () => ({
  useCloudLinkController: () => {
    const linkData = testState.linkData;
    const linkRevoked = linkData?.linkRevoked ?? false;
    const managedTunnelActive =
      !linkRevoked && (linkData?.managedTunnelActive ?? linkData?.linked ?? false);
    const publishAgentActivity = linkData?.publishAgentActivity ?? false;
    const holdWebhooksWhileOffline = linkData?.holdWebhooksWhileOffline ?? false;
    const linked = !linkRevoked && (linkData?.linked ?? false);
    const replacesLink = (desired: { managedTunnel: boolean; publish: boolean }) =>
      (desired.managedTunnel || desired.publish) &&
      (!linked || managedTunnelActive !== desired.managedTunnel);
    return {
      isSignedIn: testState.isSignedIn,
      linkState: {
        target: { environmentId: EnvironmentId.make("cpc") },
        data: linkData,
        error: null,
        isPending: false,
        refresh: vi.fn(),
      },
      linked,
      linkRevoked,
      managedTunnelActive,
      managedTunnelOutOfSync: false,
      publishAgentActivity,
      holdWebhooksWhileOffline,
      operationError: null,
      tunnelLimit: null,
      needsRelayConfiguration: () => false,
      needsSignIn: (desired: { managedTunnel: boolean; publish: boolean }) =>
        testState.isSignedIn === false && linkData !== null && replacesLink(desired),
      reconcileCloudState: testState.reconcileCloudState,
    };
  },
}));
vi.mock(import("~/cloud/useT3ConnectTurnOn"), () => ({
  useT3ConnectTurnOn: () => ({ kind: "here" as const }),
}));
vi.mock(import("../clerk/useT3ConnectAuthPrompt"), () => ({
  useT3ConnectAuthPrompt: () => ({ openAuthPrompt: testState.openAuthPrompt }),
}));
vi.mock(import("~/state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: () => undefined,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (_id, scope) =>
    scope === AuthRelayReadScope || scope === AuthRelayWriteScope,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: () => vi.fn(),
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } as never };
});

import { CloudLinkRow } from "./SavedEnvironmentRows";

const CPC = EnvironmentId.make("cpc");

function setup(linkData: EnvironmentCloudLinkStateResult) {
  testState.isSignedIn = false;
  testState.linkData = linkData;
  testState.reconcileCloudState.mockReset();
  testState.reconcileCloudState.mockResolvedValue(true);
  testState.openAuthPrompt.mockReset();
  testState.toast.mockReset();
  return {
    [Symbol.dispose]() {
      testState.linkData = null;
    },
  };
}

describe("CloudLinkRow signed-out host state", () => {
  it("shows active tunnel status and allows turning T3 Connect off while signed out", async () => {
    using _setup = setup({
      linked: true,
      cloudUserId: "user-1",
      relayUrl: "https://relay.example.com",
      relayIssuer: "https://relay.example.com",
      managedTunnelActive: true,
      publishAgentActivity: false,
      holdWebhooksWhileOffline: false,
      reachability: {
        status: "reachable",
        checkedAt: "2026-12-08T00:00:00.000Z",
        readyConnections: 4,
        protocol: "quic",
      },
    });
    await using screen = await render(
      <CloudLinkRow environmentId={CPC} canReadRelay canManageRelay connectDeviceApproval={null} />,
    );

    await expect
      .element(
        screen.getByText("This environment is available to your other devices through T3 Connect."),
      )
      .toBeVisible();
    const switches = screen.getByRole("switch").all();
    expect(switches.length).toBe(3);
    const t3ConnectSwitch = switches[0]!;
    await expect.element(t3ConnectSwitch).toBeChecked();
    await expect.element(t3ConnectSwitch).toBeEnabled();

    await t3ConnectSwitch.click();
    expect(testState.reconcileCloudState).toHaveBeenCalledExactlyOnceWith({
      managedTunnel: false,
      publish: false,
    });
    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "T3 Connect unlinked",
        description: expect.stringContaining("deregister it from Account on another signed-in"),
      }),
    );
  });

  it("disables only the tunnel switch when publish agent activity is also on while signed out", async () => {
    using _setup = setup({
      linked: true,
      cloudUserId: "user-1",
      relayUrl: "https://relay.example.com",
      relayIssuer: "https://relay.example.com",
      managedTunnelActive: true,
      publishAgentActivity: true,
      holdWebhooksWhileOffline: false,
    });
    await using screen = await render(
      <CloudLinkRow environmentId={CPC} canReadRelay canManageRelay connectDeviceApproval={null} />,
    );

    const switches = screen.getByRole("switch").all();
    expect(switches.length).toBe(3);
    await expect.element(switches[0]!).toBeDisabled();
    await expect.element(switches[1]!).toBeEnabled();
  });

  it("still shows Sign in when unlinked or revoked while signed out", async () => {
    using _setup = setup({
      linked: false,
      cloudUserId: null,
      relayUrl: null,
      relayIssuer: null,
      linkRevoked: true,
      managedTunnelActive: false,
      publishAgentActivity: false,
    });
    await using screen = await render(
      <CloudLinkRow environmentId={CPC} canReadRelay canManageRelay connectDeviceApproval={null} />,
    );

    await expect
      .element(
        screen.getByText("This environment was removed from T3 Connect. Sign in to link it again."),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
  });
});
