import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderInstance,
  ProviderNativeChildWorkRequest,
} from "@t3tools/provider-core/server/driver";
import { twinProviderInstance } from "@t3tools/provider-testing/twinProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as NativeChildWorkQuery from "../../orchestration-v2/NativeChildWorkQuery.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../config.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  describeAntigravitySubagentLaunches,
  readAntigravityChildWork,
} from "../acp/AntigravityChildWork.ts";
import {
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  ROOT,
} from "../acp/AntigravityChildWork.testkit.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import * as ProviderInstanceRegistry from "../ProviderInstanceRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../unavailableProviderSnapshot.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const sourceInstanceId = ProviderInstanceId.make("antigravity-source");
const twinInstanceId = ProviderInstanceId.make("antigravity-twin");
const twinDriverKind = ProviderDriverKind.make("antigravityTwin");
const childThreadId = ThreadId.make("thread-child");
const launch = describeAntigravitySubagentLaunches([LAUNCH]);

// A permission-prompt batch in session ROOT, plus an older batch with no launch text in `olderRun`.
// `rootThreadSession` is where the root provider thread points now; a rollback moves it.
const records = (
  olderRun: string,
  rootThreadSession: string,
  owner: { readonly instanceId: ProviderInstanceId; readonly driver: string },
) => ({
  thread: {
    id: childThreadId,
    creationSource: "provider",
    lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
    forkedFrom: { type: "node", nodeId: "subagent-new" },
  },
  subagents: [
    {
      id: "subagent-new",
      childThreadId,
      driver: owner.driver,
      origin: "provider_native",
      providerInstanceId: owner.instanceId,
      runId: "run-root",
      nativeTaskRef: { nativeId: "35bea692fa95447fbdae6333fec5515f" },
      ...launch,
    },
    {
      id: "subagent-old",
      childThreadId: "thread-old",
      driver: owner.driver,
      origin: "provider_native",
      providerInstanceId: owner.instanceId,
      runId: olderRun,
      nativeTaskRef: { nativeId: "0ld" },
      title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
      prompt: "Running",
    },
  ],
  runs: [
    { id: "run-root", providerThreadId: "provider-root", activeAttemptId: "attempt-root" },
    {
      id: "run-root-earlier",
      providerThreadId: "provider-root",
      activeAttemptId: "attempt-root-earlier",
    },
    { id: "run-other", providerThreadId: "provider-other", activeAttemptId: null },
  ],
  attempts: [
    { id: "attempt-root", nativeThreadId: ROOT },
    { id: "attempt-root-earlier", nativeThreadId: ROOT },
  ],
  providerThreads: [
    {
      id: "provider-root",
      providerInstanceId: owner.instanceId,
      nativeThreadRef: { nativeId: rootThreadSession },
    },
    {
      id: "provider-other",
      providerInstanceId: owner.instanceId,
      nativeThreadRef: { nativeId: "00000000-0000-4000-8000-000000000000" },
    },
  ],
});

// What AntigravityDriver publishes on its instance, bound to the instance's own profile.
const antigravityInstance = Effect.fn("antigravityInstance")(function* (id: ProviderInstanceId) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, id);
  const driverKind = ProviderDriverKind.make("antigravity");
  const provider = yield* buildUnavailableProviderSnapshot({
    driverKind,
    instanceId: id,
    reason: "Not started in this test.",
  });
  return {
    instanceId: id,
    driverKind,
    snapshot: {
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
    },
    readNativeChildWork: (request: ProviderNativeChildWorkRequest) =>
      readAntigravityChildWork({ profileDirectory: profile, ...request }).pipe(Effect.orDie),
  } as unknown as ProviderInstance;
});

const readChildren = (
  olderRun: string,
  options: {
    readonly rootThreadSession?: string;
    readonly instance?: (real: ProviderInstance) => ProviderInstance;
    readonly driver?: string;
    /** The Antigravity instance whose profile holds the records; one profile per test that writes it. */
    readonly source?: ProviderInstanceId;
  } = {},
) =>
  Effect.gen(function* () {
    const real = yield* antigravityInstance(options.source ?? instanceId);
    const instance = options.instance?.(real) ?? real;
    const owner = { instanceId: instance.instanceId, driver: options.driver ?? "antigravity" };
    const query = yield* NativeChildWorkQuery.NativeChildWorkQuery.pipe(
      Effect.provide(
        NativeChildWorkQuery.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed(
                    records(olderRun, options.rootThreadSession ?? ROOT, owner) as never,
                  ),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: (id) =>
                  Effect.succeed(id === instance.instanceId ? instance : undefined),
              }),
            ),
          ),
        ),
      ),
    );
    return (yield* query.getNativeChildWork({ threadId: childThreadId })).children;
  });

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    // Short: Antigravity's database below it must fit Windows MAX_PATH.
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-ncw-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("NativeChildWorkQuery", (it) => {
  it.effect("weighs only batches from the same agent session", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
      yield* makeProfile({
        profile,
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const fromOtherSession = yield* readChildren("run-other");
      expect(fromOtherSession.map((child) => child.conversationId)).toEqual([CHILD]);
      // An earlier run in the same session may own the only record.
      expect(yield* readChildren("run-root-earlier")).toEqual([]);
      // After a rollback, kept batches still read the session they ran in.
      const rolledBack = "1a7f8b0c-3c55-4c1e-9a43-5d0e2b6f9c11";
      expect(
        (yield* readChildren("run-other", { rootThreadSession: rolledBack })).map(
          (child) => child.conversationId,
        ),
      ).toEqual([CHILD]);
      expect(yield* readChildren("run-root-earlier", { rootThreadSession: rolledBack })).toEqual(
        [],
      );
    }),
  );

  it.effect("gives a renamed Antigravity twin the same native child work", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, sourceInstanceId);
      yield* makeProfile({
        profile,
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const children = yield* readChildren("run-other", {
        source: sourceInstanceId,
        driver: twinDriverKind,
        instance: (real) =>
          twinProviderInstance(real, { driverKind: twinDriverKind, instanceId: twinInstanceId }),
      });
      expect(children.map((child) => child.conversationId)).toEqual([CHILD]);
    }),
  );

  it.effect("reads nothing for an instance that declares no native child work", () =>
    Effect.gen(function* () {
      expect(
        yield* readChildren("run-other", {
          instance: ({ readNativeChildWork: _hook, ...withoutHook }) => withoutHook,
        }),
      ).toEqual([]);
    }),
  );
});
