import type { DetectedManualStepEntry } from "@t3tools/client-runtime/state/manualSteps";
import type { DetectedManualStep, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { StrictMode, useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import SignInAllDialog from "./SignInAllDialog";

const refresh = vi.hoisted(() => vi.fn());

// Values the test changes while the dialog is open.
const { minute, loginExpiresAt } = vi.hoisted(() => {
  const changing = (value: string) => {
    const listeners = new Set<() => void>();
    return {
      get: () => value,
      set: (next: string) => {
        value = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
  };
  return {
    minute: changing("2026-12-07T10:00"),
    loginExpiresAt: changing("2027-01-03T00:00:00.000Z"),
  };
});

vi.mock("../../hooks/useNowMinute", () => ({
  useNowMinute: () => useSyncExternalStore(minute.subscribe, minute.get),
}));

vi.mock("../settings/ProviderAuthenticationSection", () => ({
  ProviderAuthenticationSection: () => null,
}));

vi.mock("../../state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/server")>();
  const providers = () => [
    {
      instanceId: "claude",
      driver: "claudeAgent",
      enabled: true,
      installed: true,
      auth: { status: "authenticated", loginExpiresAt: loginExpiresAt.get() },
    },
  ];
  const providersAtom = Atom.make((get) => {
    get.addFinalizer(loginExpiresAt.subscribe(() => get.setSelf(providers())));
    return providers();
  });
  return {
    ...original,
    serverEnvironment: { ...original.serverEnvironment, providersValueAtom: () => providersAtom },
  };
});

// Both kinds of step read the server's answer, which here says a sign-in already worked.
vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: { phase: "succeeded", flowId: "earlier" }, error: null }),
}));

vi.mock("../mcp/McpSignInFlow", () => ({ McpSignInFlow: () => null }));

vi.mock("../../state/manualSteps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/manualSteps")>()),
  useManualSteps: () => ({ state: null, refresh }),
}));

const entry = {
  environmentId: "environment-mac" as EnvironmentId,
  step: {
    id: "mcp-needs-auth:codex",
    kind: "mcp-needs-auth",
    machine: "Mac",
    instanceId: "codex",
    driver: "claudeAgent",
    accountName: "codex",
    serverName: "linear",
  } as DetectedManualStep,
} as DetectedManualStepEntry;

it("a step that already signed in reads the list once, even under StrictMode", async () => {
  refresh.mockClear();
  await using _screen = await render(
    <StrictMode>
      <SignInAllDialog entries={[entry]} onClose={() => {}} />
    </StrictMode>,
    { router: "/" },
  );
  await expect.element(page.getByRole("button", { name: "Finish" })).toBeEnabled();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("a renewed login reads the list again when the account changes, not every minute", async () => {
  refresh.mockClear();
  const renewed = {
    environmentId: "environment-mac" as EnvironmentId,
    step: {
      id: "login-expired:claude",
      kind: "login-expired",
      machine: "Mac",
      instanceId: "claude",
      driver: "claudeAgent",
      expiresAt: "2026-12-01T00:00:00.000Z",
    } as DetectedManualStep,
  } as DetectedManualStepEntry;
  await using _screen = await render(<SignInAllDialog entries={[renewed]} onClose={() => {}} />, {
    router: "/",
  });
  await expect.element(page.getByRole("button", { name: "Finish" })).toBeEnabled();
  expect(refresh).toHaveBeenCalledTimes(1);

  await act(() => minute.set("2026-12-07T10:01"));
  expect(refresh).toHaveBeenCalledTimes(1);

  await act(() => loginExpiresAt.set("2027-01-04T00:00:00.000Z"));
  expect(refresh).toHaveBeenCalledTimes(2);
});
