import {
  type AuthGrantScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { activateLanguage } from "@t3tools/shared/i18n";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AuthorizedClientsHeaderAction } from "./AuthorizedClientsSettings";

const localId = EnvironmentId.make("local");
const serviceId = EnvironmentId.make("service");

const state = vi.hoisted(() => ({
  primaryEnvironmentId: null as string | null,
  policies: new Map<string, unknown>(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => state.primaryEnvironmentId) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map(
      [...state.policies].map(([environmentId, managedPolicy]) => [
        environmentId,
        { managedPolicy },
      ]),
    )) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => vi.fn()) as never,
}));

const remoteClientsOff: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: { clients: ["desktop"] },
};

function setup(policies: ReadonlyArray<readonly [EnvironmentId, ManagedPolicySummary]>) {
  state.primaryEnvironmentId = localId;
  state.policies = new Map(policies);
}

const renderHeader = (
  environmentId: EnvironmentId,
  delegatableScopes: ReadonlyArray<AuthGrantScope> = [],
) =>
  render(
    <AuthorizedClientsHeaderAction
      environmentId={environmentId}
      onPairingLinkCreated={() => {}}
      clientSessions={null}
      isRevokingOtherClients={false}
      onRevokeOtherClients={() => {}}
      delegatableScopes={delegatableScopes}
    />,
  );

describe("AuthorizedClientsHeaderAction", () => {
  it("keeps every action inside a narrow section when a label is longer than the row", async () => {
    setup([]);
    await using screen = await renderHeader(serviceId);
    // A 320px phone leaves less room than a translated label needs.
    screen.container.style.cssText = "display: flex; width: 130px";

    const right = screen.container.getBoundingClientRect().right;
    const buttons = screen.getByRole("button").elements();
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(right);
    }
  });

  const denial = managedCapabilityDenial(remoteClientsOff, "remoteClients")!;

  it("translates what each permission allows in the pairing dialog", async () => {
    using cleanup = new DisposableStack();
    cleanup.defer(() =>
      activateLanguage({ language: "en", formattingLocale: "en-US", catalog: {} }),
    );
    activateLanguage({
      language: "uk",
      formattingLocale: "uk",
      catalog: {
        "Create link": "Створити посилання",
        "View environment": "Перегляд середовища",
        "Read threads, status, checkpoints, and configuration.": "Читати чати й налаштування.",
      },
    });
    setup([]);
    await using screen = await renderHeader(serviceId, [AuthOrchestrationReadScope]);
    await screen.getByRole("button", { name: "Створити посилання" }).click();
    await expect
      .element(
        page.getByRole("checkbox", { name: "Перегляд середовища Читати чати й налаштування." }),
      )
      .toBeVisible();
  });

  it("follows the selected service's policy, not the primary's", async () => {
    setup([[serviceId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("group", { name: denial })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
  });

  it("leaves pairing open on an unmanaged service when the primary is managed", async () => {
    setup([[localId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeEnabled();
    expect(screen.getByRole("group", { name: denial }).query()).toBeNull();
  });
});
