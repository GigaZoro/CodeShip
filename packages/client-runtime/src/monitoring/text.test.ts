import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  MonitoringFixChatError,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "@effect/vitest";

import { activeFixChatCount, type MonitoringFixChatEntry } from "./aggregate.ts";
import {
  FINDING_DETAIL_LABELED,
  monitoringFixChatFailureMessage,
  monitoringFixChatRow,
} from "./text.ts";

describe("monitoringFixChatFailureMessage", () => {
  it.each([
    [
      "an unsupported Auto selection",
      new MonitoringFixChatError({
        reason: "no-model",
        detail: "",
        quotaAwareAutoUnsupported: true,
      }),
      "That machine does not support quota-aware Auto. Choose a provider model in its settings, then try again.",
    ],
    [
      "the server's reason",
      new MonitoringFixChatError({ reason: "no-model", detail: "" }),
      "No provider account on that machine is signed in. Sign in to one, then try again.",
    ],
    [
      "a refused grant",
      new EnvironmentAuthorizationError({
        message: "",
        requiredScope: AuthOrchestrationOperateScope,
      }),
      "This connection may not start chats on that machine.",
    ],
    [
      "any other failure as unreachable",
      new Error("socket closed"),
      "Could not reach the machine that runs the chat.",
    ],
  ])("words %s", (_, error, message) => {
    expect(monitoringFixChatFailureMessage(Cause.fail(error))).toBe(message);
  });
});

describe("FINDING_DETAIL_LABELED", () => {
  it("shows the longest helper detail on delegate_wait findings", () => {
    expect(FINDING_DETAIL_LABELED.has("delegate_wait")).toBe(true);
  });
});

describe("monitoringFixChatRow", () => {
  const envId = EnvironmentId.make("env-1");
  const projectId = ProjectId.make("proj-1");
  const entry = (
    overrides: Partial<MonitoringFixChatEntry["fixChat"]> = {},
    liveStatus?: MonitoringFixChatEntry["liveStatus"],
  ): MonitoringFixChatEntry => ({
    environmentId: envId,
    environmentLabel: "Workstation",
    liveStatus: liveStatus ?? "running",
    fixChat: {
      threadId: ThreadId.make("monitoring-fix:1"),
      code: "slow_command",
      startedAt: "2026-11-20T10:30:00.000Z",
      scope: {
        view: {
          since: "2026-11-13T00:00:00.000Z",
          until: "2026-11-20T00:00:00.000Z",
          projectId,
        },
      },
      environmentId: envId,
      analyzerVersion: 8,
      dismissedAt: null,
      snapshot: {
        hitChats: 14,
        scopeChats: 40,
        wastedMs: 3 * 60 * 60 * 1_000,
      },
      status: "running",
      settledAt: null,
      projectId,
      ...overrides,
    },
  });

  it("formats scope, live status, and Open chat eligibility", () => {
    const row = monitoringFixChatRow(entry(), () => "CodeShip");
    expect(row).toMatchObject({
      weakPointTitle: "Slow commands",
      scopeSummary: "14 chats, 3h lost, 7 days, CodeShip",
      statusLabel: "Running",
      canOpen: true,
      dismissed: false,
    });
  });

  it("marks deleted chats unopenable and excludes dismissed chats from activeFixChatCount", () => {
    const deleted = entry({ status: "deleted", projectId: null }, "deleted");
    const dismissed = entry({
      threadId: ThreadId.make("monitoring-fix:2"),
      dismissedAt: "2026-11-20T12:00:00.000Z",
    });
    const row = monitoringFixChatRow(deleted, () => "CodeShip");
    expect(row).toMatchObject({
      statusLabel: "Chat deleted",
      canOpen: false,
    });
    expect(activeFixChatCount([deleted, dismissed])).toBe(1);
  });
});
