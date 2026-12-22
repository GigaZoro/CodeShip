import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type ButtonProps = { label: string; disabled?: boolean; onPress: () => void };

const state = vi.hoisted(() => ({ respond: vi.fn(), pendingAtom: null as unknown }));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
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
vi.mock("./PendingApprovalCard", () => ({
  defaultApprovalOptions: () => [{ decision: "accept", label: "Approve" }],
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { pendingRequestsAtom: () => state.pendingAtom },
  threadEnvironment: { respondToApproval: {} },
}));

import { NeedsYouRowApproval } from "./NeedsYouRowApproval";

const pending = (id: string) => ({
  approvals: [
    {
      requestId: RuntimeRequestId.make(id),
      requestKind: "command",
      detail: `Run ${id}`,
      createdAt: "2026-12-22T00:00:00.000Z",
      responseCapability: "live",
    },
  ],
  userInputs: [],
});

it("a late failure neither unlocks nor explains the next approval", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
  const requests = Atom.make(pending("first"));
  state.pendingAtom = requests;
  const first = Promise.withResolvers<unknown>();
  state.respond.mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}));
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <NeedsYouRowApproval threadRef={threadRef} title="Build" sidebarPane={false} />
      </RegistryContext>,
    ),
  );
  const button = () => container.querySelector("button")!;

  await act(async () => button().click());
  await act(async () => registry.set(requests, pending("second")));
  await act(async () => button().click());
  expect(state.respond).toHaveBeenCalledTimes(2);
  await act(async () => {
    first.resolve(AsyncResult.failure(Cause.fail(new Error("Too late"))));
    await first.promise;
  });

  expect(container.textContent).toContain("Run second");
  expect(button().disabled).toBe(true);
  expect(container.textContent).not.toContain("Too late");
});
