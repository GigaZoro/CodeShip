import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useLayoutEffect, useRef } from "react";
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
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { usePendingThreadRequests } from "./usePendingThreadRequests";

const requestId = RuntimeRequestId.make("approval");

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
  const environmentId = EnvironmentId.make("env");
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

it("keeps an answered approval locked while its card is still shown, and unlocks it after a failure", async () => {
  respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))))
    .mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(<Probe projection={approvalProjection()} />);

  await act(() => requests.onRespondToApproval(requestId, "accept"));
  expect(requests.respondingRequestIds).toEqual([]);

  await act(() => requests.onRespondToApproval(requestId, "decline"));
  expect(requests.respondingRequestIds).toEqual([requestId]);
});

it("unlocks a request that is asked again under the same id", async () => {
  respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const asked = approvalProjection();
  await using screen = await render(<Probe projection={asked} />);
  await act(() => requests.onRespondToApproval(requestId, "accept"));
  expect(requests.respondingRequestIds).toEqual([requestId]);

  await screen.rerender(<Probe projection={{ ...asked, runtimeRequests: [], turnItems: [] }} />);
  await screen.rerender(<Probe projection={asked} />);

  expect(requests.pendingApprovals).toHaveLength(1);
  expect(requests.respondingRequestIds).toEqual([]);
});
