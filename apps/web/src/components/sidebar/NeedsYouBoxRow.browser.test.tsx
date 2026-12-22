import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), pendingAtom: null as unknown }));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/threads")>();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: () => state.pendingAtom,
    },
  };
});

import { NeedsYouBoxRow } from "./NeedsYouBoxRow";

const approval = (id: string) => ({
  requestId: RuntimeRequestId.make(id),
  requestKind: "command",
  detail: `Run ${id}`,
  createdAt: "2026-12-22T00:00:00.000Z",
  responseCapability: "live",
});
const question = (id: string) => ({
  requestId: RuntimeRequestId.make(id),
  createdAt: "2026-12-22T00:00:00.000Z",
  responseCapability: "live",
  questions: [
    {
      id: "choice",
      header: "Choice",
      question: `Ask ${id}`,
      options: [
        { label: "Yes", description: "" },
        { label: "No", description: "" },
      ],
      multiSelect: false,
    },
  ],
});

function row(kind: "approval" | "user_input") {
  const thread = {
    environmentId: EnvironmentId.make("env"),
    id: ThreadId.make("thread"),
    title: "Build",
    hasPendingApprovals: kind === "approval",
    hasPendingUserInput: kind === "user_input",
    updatedAt: "2026-12-22T00:00:00.000Z",
    latestRun: null,
    runtime: null,
    session: null,
    source: { pendingRuntimeRequest: { id: "first", kind } },
  } as unknown as EnvironmentThreadShell;
  const ignore = () => {};
  return (
    <ul>
      <NeedsYouBoxRow
        thread={thread}
        since={0}
        placement="box"
        isOpen={false}
        project={null}
        projectDisplayName={null}
        jumpLabel={null}
        settlementSupported={false}
        laterSupported={false}
        onOpen={ignore}
        onDecideLater={ignore}
        onPutBack={ignore}
        onSettle={ignore}
      />
    </ul>
  );
}

it.each([
  { kind: "approval", button: "Approve", request: approval, list: "approvals" },
  { kind: "user_input", button: "Yes", request: question, list: "userInputs" },
] as const)(
  "a late $kind failure neither unlocks nor explains the next request",
  async ({ kind, button, request, list }) => {
    const pending = (id: string) => ({ approvals: [], userInputs: [], [list]: [request(id)] });
    const requests = Atom.make(pending("first"));
    state.pendingAtom = requests;
    const first = Promise.withResolvers<unknown>();
    state.respond
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValue(new Promise(() => {}));
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext value={registry}>{row(kind)}</RegistryContext>,
    );
    const answer = screen.getByRole("button", { name: button, exact: true });

    await answer.click();
    registry.set(requests, pending("second"));
    await expect.element(screen.getByText(/second/)).toBeInTheDocument();
    await answer.click();
    expect(state.respond).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.resolve(AsyncResult.failure(Cause.fail(new Error("Too late"))));
      await first.promise;
    });

    await expect.element(answer).toBeDisabled();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  },
);
