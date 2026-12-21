import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import * as Clipboard from "expo-clipboard";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

type ButtonProps = { label: string; disabled?: boolean; onPress: () => void };

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  Pressable: ({ children, disabled, onPress }: ButtonProps & { children: ReactNode }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, disabled, onPress }: ButtonProps) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { updateMetadata: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      retryUsageLimit: { permissionAtom: () => Atom.make(true) },
      checkApiCredit: { permissionAtom: (id: EnvironmentId) => Atom.make(id === "credit-enabled") },
    },
  };
});
const openSettings = vi.hoisted(() => vi.fn());
vi.mock("../settings/settings-navigation", () => ({ openSettings }));

import { UsageLimitRecoveryCard } from "./UsageLimitRecoveryCard";

const DAY_MS = 24 * 60 * 60 * 1000;

function failedThread(
  resetAt: string | null,
  lastErrorCode?: string,
  lastErrorClass = "usage_limit",
): EnvironmentThreadShell {
  return {
    id: "thread-1",
    updatedAt: new Date(0).toISOString(),
    snoozedUntil: null,
    latestRun: { runId: "run-1", completedAt: new Date(0).toISOString() },
    limitRecovery: null,
    runtime: { status: "failed", lastErrorClass, lastErrorCode, usageLimitResetAt: resetAt },
  } as unknown as EnvironmentThreadShell;
}

describe("UsageLimitRecoveryCard", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    return () => {
      vi.unstubAllGlobals();
    };
  });

  it.each([
    ["credit-enabled", true, null],
    ["plan-only", false, null],
    ["credit-enabled", false, "Check API credit"],
  ] as const)(
    "gates the Claude credit action on %s with charge stop %s",
    (environmentId, charged, label) => {
      using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
      vi.useFakeTimers({ now: Date.parse("2026-11-15T00:00:00Z") });
      const container = document.createElement("div");
      const root = createRoot(container);
      using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
      const thread = failedThread(null, "api_credit_exhausted");
      const instanceId = ProviderInstanceId.make("claude_test");
      const stopped = {
        ...thread,
        runtime: { ...thread.runtime!, providerInstanceId: instanceId },
      };
      const credit: ServerProviderApiCredit = {
        linkedPlanInstanceId: instanceId,
        grantUsd: 10,
        cycleStart: "2026-11-01T00:00:00Z",
        cycleEnd: "2026-12-01T00:00:00Z",
        checkedAt: "2026-11-15T00:00:00Z",
        meteringStartedAt: "2026-11-01T00:00:00Z",
        balanceState: "exhausted",
        spendUsd: 0,
        estimatedRemainingUsd: null,
        spendSource: "metered",
        unpricedUsage: false,
        billingConfirmedUntil: "2026-12-01T00:00:00Z",
        ...(charged ? { chargeStopped: true } : {}),
      };
      act(() =>
        root.render(
          <UsageLimitRecoveryCard
            thread={stopped}
            environmentId={environmentId as EnvironmentId}
            credit={credit}
          />,
        ),
      );
      if (charged) expect(container.textContent).toContain("Usage → API credits");
      expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual(
        label === null ? [] : [label],
      );
    },
  );

  // Older servers report ChatGPT sharing limits as provider errors and may store a reset.
  it.each([
    [CHATGPT_USAGE_LIMIT_CODE, "usage_limit", null, ["Manage usage"]],
    [CHATGPT_WORKSPACE_USAGE_LIMIT_CODE, "usage_limit", null, ["Copy request for admin"]],
    [CHATGPT_USAGE_LIMIT_CODE, "provider_error", null, ["Manage usage"]],
    [
      CHATGPT_USAGE_LIMIT_CODE,
      "usage_limit",
      new Date(DAY_MS).toISOString(),
      ["Manage usage", "Resume at reset", "Snooze until reset"],
    ],
  ])("shows one ChatGPT notice for %s (%s, reset %s)", (code, errorClass, resetAt, actions) => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: 0 });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(resetAt, code, errorClass)}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    expect(container.textContent).toContain("ChatGPT usage limit reached");
    expect(container.textContent).not.toContain("did not report a reset time");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual(
      actions,
    );
  });

  it("drops a failed copy's error once a retry copies the request", async () => {
    vi.mocked(Clipboard.setStringAsync)
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(true);
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(null, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE)}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    const copy = () => container.querySelector("button")!.click();
    await act(async () => copy());
    expect(container.textContent).toContain("Could not copy the request");
    await act(async () => copy());
    expect(container.textContent).toContain("Request copied");
    expect(container.textContent).not.toContain("Could not copy the request");
  });

  it("ignores a second copy while the first is still in flight", async () => {
    const first = Promise.withResolvers<boolean>();
    vi.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(first.promise);
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(null, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE)}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    const copy = () => container.querySelector("button")!.click();
    act(() => copy());
    act(() => copy());
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(true));
    expect(container.textContent).toContain("Request copied");
  });

  it("disables Snooze once a reset more than 24.8 days away passes", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: 0 });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(new Date(30 * DAY_MS).toISOString())}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    const snooze = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Snooze until reset",
      );
    expect(snooze()?.disabled).toBe(false);
    expect(container.textContent).toContain("Usage limit reached. Resets ");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Resume at reset",
      "Snooze until reset",
    ]);

    act(() => vi.advanceTimersByTime(30 * DAY_MS));

    expect(snooze()?.disabled).toBe(true);
    expect(container.textContent).toContain("Usage limit reached. Reset ");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Resume now",
      "Snooze until reset",
    ]);
  });

  it("offers Try again and Switch sign-in for an app-cap stop, which no ChatGPT setting lifts", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    const thread = failedThread(new Date(DAY_MS).toISOString());
    const capped = {
      ...thread,
      runtime: {
        ...thread.runtime,
        lastErrorCode: "chatgpt_app_cap",
        providerInstanceId: "codex",
      },
    } as unknown as EnvironmentThreadShell;
    act(() =>
      root.render(
        <UsageLimitRecoveryCard thread={capped} environmentId={"env-1" as EnvironmentId} />,
      ),
    );
    const buttons = [...container.querySelectorAll("button")];

    act(() => buttons.find((button) => button.textContent === "Switch sign-in")?.click());

    expect(openSettings).toHaveBeenCalledWith({}, "SettingsProviderAccounts", {
      environmentId: "env-1",
      instanceId: "codex",
    });
    expect(buttons.map((button) => button.textContent)).toContain("Try again");
  });
});
