import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointRef,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AccountRouting from "./AccountRouting.ts";
import { finalReviewCommand } from "./FinalReview.ts";
import {
  createFreshAutoRotationState,
  evaluateFreshAutoCandidates,
  freshAutoLaunchLimit,
  freshAutoUsageBlock,
  selectFreshAutoCandidate,
} from "./FreshAutoSelector.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW_ISO = "2026-11-29T04:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const isoAfter = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + ms));

const PROJECT_ID = ProjectId.make("project:fresh-auto-selector");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const ACME = ProviderDriverKind.make("acme");

function makeProvider(
  instanceId: string,
  driver: ProviderDriverKind,
  modelSlug: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", funding: "included" },
    checkedAt: isoAfter(-MINUTE),
    models: [
      {
        slug: modelSlug,
        name: modelSlug,
        aliases: [],
        isCustom: false,
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeExhaustedWindow(resetsAt: string): ServerProviderUsageWindow {
  return {
    id: "primary",
    kind: "session",
    label: "Session",
    usedPercent: 100,
    resetsAt,
    windowDurationMins: 300,
  };
}

function makeSettings(
  providers: ReadonlyArray<ServerProvider>,
  overrides: Partial<ServerSettings> = {},
): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    failoverLimitedThreads: false,
    providerInstances: Object.fromEntries(
      providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: true },
      ]),
    ),
    providerInstanceFailoverOrder: providers.map((provider) => provider.instanceId),
    ...overrides,
  };
}

describe("FreshAutoSelector (AB#7420)", () => {
  it("rotates by provider first on equally eligible unknown meters: 9 jobs across 3 providers give 3 starts each even when one provider has 5 accounts", () => {
    const providers = [
      makeProvider("claude_1", CLAUDE, "claude-opus-5-5"),
      makeProvider("claude_2", CLAUDE, "claude-opus-5-5"),
      makeProvider("claude_3", CLAUDE, "claude-opus-5-5"),
      makeProvider("claude_4", CLAUDE, "claude-opus-5-5"),
      makeProvider("claude_5", CLAUDE, "claude-opus-5-5"),
      makeProvider("codex_1", CODEX, "gpt-6.2-astra"),
      makeProvider("ag_1", ANTIGRAVITY, "gemini-4-neon"),
    ];
    const settings = makeSettings(providers);
    const rotation = createFreshAutoRotationState();
    const byDriver = new Map<ProviderDriverKind, number>();
    const claudeInstances: Array<string> = [];

    for (let job = 0; job < 9; job++) {
      const result = selectFreshAutoCandidate(
        {
          selection: {
            instanceId: ProviderInstanceId.make("claude_1"),
            model: "placeholder",
            quotaAwareAuto: true,
          },
          projectId: PROJECT_ID,
          settings,
          providers,
          recordedLimits: new Map(),
          mcpSignInsNeeded: new Map(),
          nowMs: NOW_MS,
        },
        rotation,
      );
      assert.equal(result.status, "selected");
      if (result.status !== "selected") continue;
      byDriver.set(result.candidate.driver, (byDriver.get(result.candidate.driver) ?? 0) + 1);
      if (result.candidate.driver === CLAUDE) {
        claudeInstances.push(result.candidate.instanceId);
      }
      assert.equal(result.selection.quotaAwareAuto, undefined);
      assert.equal(result.selection.autoAccount, true);
    }

    assert.equal(byDriver.get(CLAUDE), 3);
    assert.equal(byDriver.get(CODEX), 3);
    assert.equal(byDriver.get(ANTIGRAVITY), 3);
    assert.deepEqual(claudeInstances, ["claude_1", "claude_2", "claude_3"]);
  });

  it("enumerates project-enabled instances from the destination registry with no driver whitelist, supporting an additional 4th provider and unknown data", () => {
    const providers = [
      makeProvider("claude_1", CLAUDE, "claude-opus-5-5"),
      makeProvider("codex_1", CODEX, "gpt-6.2-astra"),
      makeProvider("ag_1", ANTIGRAVITY, "gemini-4-neon"),
      makeProvider("acme_1", ACME, "acme-frontier", {
        usageLimits: undefined,
      }),
      makeProvider("acme_unverified", ACME, "acme-frontier", {
        auth: { status: "authenticated", funding: "unknown" },
      }),
      makeProvider("acme_disabled", ACME, "acme-frontier"),
    ];
    const settings = makeSettings(providers, {
      projectSettingsOverrides: {
        [PROJECT_ID]: {
          providerInstances: {
            [ProviderInstanceId.make("acme_disabled")]: { enabled: false },
          },
        },
      },
    });
    const rotation = createFreshAutoRotationState();
    const counts = new Map<ProviderDriverKind, number>();

    for (let i = 0; i < 8; i++) {
      const picked = selectFreshAutoCandidate(
        {
          projectId: PROJECT_ID,
          settings,
          providers,
          recordedLimits: new Map(),
          mcpSignInsNeeded: new Map(),
          nowMs: NOW_MS,
        },
        rotation,
      );
      assert.equal(picked.status, "selected");
      if (picked.status !== "selected") continue;
      assert.notEqual(picked.candidate.instanceId, ProviderInstanceId.make("acme_unverified"));
      assert.notEqual(picked.candidate.instanceId, ProviderInstanceId.make("acme_disabled"));
      counts.set(picked.candidate.driver, (counts.get(picked.candidate.driver) ?? 0) + 1);
    }

    assert.equal(counts.get(CLAUDE), 2);
    assert.equal(counts.get(CODEX), 2);
    assert.equal(counts.get(ANTIGRAVITY), 2);
    assert.equal(counts.get(ACME), 2);
  });

  it("balances fresh Auto across providers regardless of failoverLimitedThreads being false and keeps eligibility and dispatch in agreement", () => {
    const claudeReset = isoAfter(2 * HOUR);
    const codexReset = isoAfter(30 * MINUTE);
    const exhaustedClaude = makeProvider("claude_1", CLAUDE, "claude-opus-5-5", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [makeExhaustedWindow(claudeReset)],
      },
    });
    const healthyCodex = makeProvider("codex_1", CODEX, "gpt-6.2-astra");
    const exhaustedCodex = makeProvider("codex_1", CODEX, "gpt-6.2-astra", {
      usageLimits: {
        checkedAt: isoAfter(-MINUTE),
        windows: [makeExhaustedWindow(codexReset)],
      },
    });
    const quotaSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claude_1"),
      model: "placeholder",
      quotaAwareAuto: true,
    };

    // Sole-provider progress: Claude is exhausted, Codex is healthy, failoverLimitedThreads is false.
    const soleInput = {
      selection: quotaSelection,
      projectId: PROJECT_ID,
      settings: makeSettings([exhaustedClaude, healthyCodex], {
        failoverLimitedThreads: false,
        autoModeProvider: CLAUDE,
      }),
      providers: [exhaustedClaude, healthyCodex],
      recordedLimits: new Map(),
      mcpSignInsNeeded: new Map(),
      nowMs: NOW_MS,
    };
    assert.isNull(freshAutoLaunchLimit(soleInput));
    assert.isNull(freshAutoUsageBlock(soleInput));
    const soleEval = evaluateFreshAutoCandidates(soleInput);
    assert.equal(soleEval.eligible.length, 1);
    const solePick = selectFreshAutoCandidate(soleInput);
    assert.equal(solePick.status, "selected");
    if (solePick.status === "selected") {
      assert.equal(solePick.selection.instanceId, ProviderInstanceId.make("codex_1"));
    }

    // No-eligible outcome: both exhausted -> eligibility, usageBlock, and dispatch agree on earliest recovery.
    const noneInput = {
      ...soleInput,
      settings: makeSettings([exhaustedClaude, exhaustedCodex], {
        failoverLimitedThreads: false,
        autoModeProvider: CLAUDE,
      }),
      providers: [exhaustedClaude, exhaustedCodex],
    };
    const limit = freshAutoLaunchLimit(noneInput);
    const block = freshAutoUsageBlock(noneInput);
    const nonePick = selectFreshAutoCandidate(noneInput);
    assert.equal(nonePick.status, "no_eligible");
    assert.equal(limit?.instanceId, ProviderInstanceId.make("codex_1"));
    assert.equal(limit?.limitedUntil, codexReset);
    assert.equal(block?.driver, CODEX);
    assert.equal(block?.until, codexReset);
    if (nonePick.status === "no_eligible") {
      assert.equal(nonePick.recovery?.resetsAt, codexReset);
    }
  });

  it("preserves options-only targets, runtime mode, background permissions, and required tools/drivers", () => {
    const noEffortProvider = makeProvider("acme_simple", ACME, "acme-basic", {
      models: [
        {
          slug: "acme-basic",
          name: "Acme Basic",
          aliases: [],
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    });
    const effortProvider = makeProvider("codex_1", CODEX, "gpt-6.2-astra", {
      supportedRuntimeModes: ["approval-required", "full-access"],
    });
    const restrictedModeProvider = makeProvider("claude_1", CLAUDE, "claude-opus-5-5", {
      supportedRuntimeModes: ["approval-required"],
    });
    const providers = [noEffortProvider, restrictedModeProvider, effortProvider];
    const settings = makeSettings(providers, {
      providerInstances: {
        [ProviderInstanceId.make("acme_simple")]: { driver: ACME, enabled: true },
        [ProviderInstanceId.make("claude_1")]: { driver: CLAUDE, enabled: true },
        [ProviderInstanceId.make("codex_1")]: { driver: CODEX, enabled: true },
      },
    });

    const picked = selectFreshAutoCandidate({
      selection: {
        instanceId: ProviderInstanceId.make("acme_simple"),
        model: "placeholder",
        options: [{ id: "effort", value: "high" }],
        quotaAwareAuto: true,
      },
      projectId: PROJECT_ID,
      settings,
      providers,
      recordedLimits: new Map(),
      mcpSignInsNeeded: new Map(),
      nowMs: NOW_MS,
      capabilities: {
        requiredRuntimeMode: "full-access",
        requireOrchestrationTools: true,
        orchestrationCapableInstanceIds: new Set([ProviderInstanceId.make("codex_1")]),
      },
    });

    assert.equal(picked.status, "selected");
    if (picked.status === "selected") {
      assert.equal(picked.selection.instanceId, ProviderInstanceId.make("codex_1"));
      assert.deepEqual(picked.selection.options, [{ id: "effort", value: "high" }]);
    }
  });

  it.effect(
    "live AccountRouting layer agrees across checkFreshAutoEligibility, launchLimit, scheduledRunBlock, failoverLaunch, and selectFreshAuto",
    () => {
      const providers = [
        makeProvider("claude_1", CLAUDE, "claude-opus-5-5"),
        makeProvider("acme_1", ACME, "acme-frontier"),
      ];
      const quotaSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_1"),
        model: "placeholder",
        quotaAwareAuto: true,
      };
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettingsService.layerTest(
              makeSettings(providers, { failoverLimitedThreads: false }),
            ).pipe(Layer.orDie),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
              streamChanges: Stream.empty,
              refreshInstance: () => Effect.succeed(providers),
            }),
            Layer.mock(ProviderMcp.ProviderMcp)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const eligibility = yield* routing.checkFreshAutoEligibility!({
          selection: quotaSelection,
          projectId: PROJECT_ID,
          background: true,
        });
        assert.equal(eligibility.eligible.length, 2);
        assert.isNull(
          yield* routing.launchLimit({
            selection: quotaSelection,
            projectId: PROJECT_ID,
            background: true,
          }),
        );
        assert.isNull(
          yield* routing.scheduledRunBlock({
            selection: quotaSelection,
            projectId: PROJECT_ID,
            delegates: [],
          }),
        );

        const first = yield* routing.failoverLaunch({
          selection: quotaSelection,
          projectId: PROJECT_ID,
          scheduled: true,
        });
        const second = yield* routing.selectFreshAuto!({
          selection: quotaSelection,
          projectId: PROJECT_ID,
          background: true,
        });
        assert.equal(second.status, "selected");
        if (second.status === "selected") {
          assert.notEqual(first.selection.instanceId, second.selection.instanceId);
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it("FinalReview emits Auto mode for quotaAwareAuto reviewers even without legacy autoModeProvider while preserving pinned reviewers", () => {
    const providers = [makeProvider("acme_1", ACME, "acme-frontier")];
    const runId = RunId.make("run:final-review");
    const messageId = MessageId.make("msg:final-review");
    const nodeId = NodeId.make("node:final-review");
    const threadId = ThreadId.make("thread:final-review");
    const command = finalReviewCommand({
      runId,
      providers,
      settings: {
        ...makeSettings(providers, { autoModeProvider: null }),
        finalReviewByDefault: true,
        finalReviewInstructions: "",
        finalReviewModelSelections: [
          {
            instanceId: ProviderInstanceId.make("acme_1"),
            model: "placeholder",
            quotaAwareAuto: true,
          },
          {
            instanceId: ProviderInstanceId.make("acme_1"),
            model: "acme-frontier",
          },
        ],
      },
      projection: {
        thread: {
          id: threadId,
          projectId: PROJECT_ID,
          title: "Test",
          modelSelection: {
            instanceId: ProviderInstanceId.make("acme_1"),
            model: "acme-frontier",
          },
          providerInstanceId: ProviderInstanceId.make("acme_1"),
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          latestRunId: runId,
          activeProviderThreadId: null,
          archivedAt: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          lineage: {
            rootThreadId: threadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
        } as never,
        runs: [
          {
            id: runId,
            status: "completed",
            userMessageId: messageId,
            rootNodeId: nodeId,
          } as never,
        ],
        messages: [
          {
            id: messageId,
            createdBy: "user",
            creationSource: "web",
          } as never,
        ],
        checkpoints: [
          {
            id: "cp:1",
            runId,
            nodeId,
            ordinalWithinScope: 1,
            status: "ready",
            ref: CheckpointRef.make("refs/t3/cp/1"),
            parentCheckpointId: null,
            files: [{ path: "apps/server/src/example.ts", additions: 1, deletions: 0 }],
          } as never,
        ],
      },
    });

    assert.isNotNull(command);
    assert.include(command!.text, `- Auto mode: {"auto":true}`);
    assert.include(
      command!.text,
      `{"target":{"providerInstanceId":"acme_1","model":"acme-frontier"}}`,
    );
    assert.isNotNull(CommandId.make(command!.commandId));
  });
});
