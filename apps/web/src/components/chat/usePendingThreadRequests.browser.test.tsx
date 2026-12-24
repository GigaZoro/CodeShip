import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

const respond = vi.hoisted(() => vi.fn());

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => respond,
}));

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { usePendingThreadRequests } from "./usePendingThreadRequests";

const environmentId = EnvironmentId.make("env");
const requestId = RuntimeRequestId.make("approval");

/** Sent answers outlive a view, so a test that leaves one settles the thread when it ends. */
const settledAfterwards = (): Disposable => ({
  [Symbol.dispose]: () =>
    makeThreadRequestsResolvedAnnouncer(environmentId, makeThreadProjectionFixture().thread.id)([]),
});

function approvalProjection(): OrchestrationV2ThreadProjection {
  const projection = makeThreadProjectionFixture();
  const nodeId = NodeId.make("approval");
  return {
    ...projection,
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "file-change",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
        createdAt: projection.updatedAt,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("approval"),
        threadId: projection.thread.id,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "waiting",
        title: null,
        startedAt: projection.updatedAt,
        completedAt: null,
        updatedAt: projection.updatedAt,
        type: "approval_request",
        requestId,
        requestKind: "file-change",
      },
    ],
  };
}

let requests: ReturnType<typeof usePendingThreadRequests>;

function Probe({ projection }: { projection: OrchestrationV2ThreadProjection }) {
  const promptRef = useRef("");
  const composerRef = useRef(null);
  const state = usePendingThreadRequests({
    environmentId,
    activeThreadId: projection.thread.id,
    serverProjection: projection,
    supportsQuestionAttachments: false,
    composerDraftTarget: { environmentId, threadId: projection.thread.id },
    setComposerDraftPrompt: () => {},
    promptRef,
    composerRef,
    setThreadError: () => {},
  });
  useLayoutEffect(() => {
    requests = state;
  });
  return null;
}

const inApp = (ui: ReactNode) => <AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>;

it("keeps an answered approval locked while its card is still shown, and unlocks it after a failure", async () => {
  using _settled = settledAfterwards();
  respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))))
    .mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(inApp(<Probe projection={approvalProjection()} />));

  await act(() => requests.onRespondToApproval(requestId, "accept"));
  expect(requests.respondingRequestIds).toEqual([]);

  await act(() => requests.onRespondToApproval(requestId, "decline"));
  expect(requests.respondingRequestIds).toEqual([requestId]);
});

it("unlocks a request that is asked again under the same id", async () => {
  respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const asked = approvalProjection();
  const announce = makeThreadRequestsResolvedAnnouncer(environmentId, asked.thread.id);
  announce(asked.runtimeRequests);
  await using _screen = await render(inApp(<Probe projection={asked} />));
  await act(() => requests.onRespondToApproval(requestId, "accept"));
  expect(requests.respondingRequestIds).toEqual([requestId]);

  await act(() => announce([]));

  expect(requests.pendingApprovals).toHaveLength(1);
  expect(requests.respondingRequestIds).toEqual([]);
});

it("keeps an answered approval locked when its chat is closed and opened again", async () => {
  using _settled = settledAfterwards();
  respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const asked = approvalProjection();
  {
    await using screen = await render(inApp(<Probe projection={asked} />));
    await act(() => requests.onRespondToApproval(requestId, "accept"));

    // Another chat can hold a request with the same id, which this answer was not for.
    const other = { ...asked, thread: { ...asked.thread, id: ThreadId.make("other-thread") } };
    await screen.rerender(inApp(<Probe projection={other} />));
    expect(requests.respondingRequestIds).toEqual([]);
  }

  await using screen = await render(inApp(<Probe projection={asked} />));
  expect(requests.respondingRequestIds).toEqual([requestId]);

  // Asked again under the same id, it can be answered again.
  const askedAgain = asked.runtimeRequests.map((request) => ({
    ...request,
    createdAt: DateTime.add(request.createdAt, { minutes: 1 }),
  }));
  await screen.rerender(inApp(<Probe projection={{ ...asked, runtimeRequests: askedAgain }} />));
  expect(requests.respondingRequestIds).toEqual([]);
});
