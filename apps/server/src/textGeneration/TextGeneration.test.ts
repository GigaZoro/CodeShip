import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { RunResult } from "@cursor/sdk";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { OnDispatch } from "@t3tools/provider-core/server/textGenerationOperations";
import * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import { CursorSettings } from "@t3tools/provider-cursor/settings";
import { makeCursorTextGeneration } from "@t3tools/provider-cursor/testing";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as AutoQuotaRouting from "../orchestration-v2/AutoQuotaRouting.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TextGenerationUsageRepository from "../persistence/TextGenerationUsage.ts";
import * as ApiCreditBalance from "../provider/ApiCreditBalance.ts";
import { confirmTestBilling, layerNoSpend } from "../provider/ApiCreditBalance.testkit.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";
import {
  TextGenerationAttribution,
  TextGenerationRequiresApiCredit,
  TextGenerationUsageSink,
} from "./TextGenerationUsage.ts";

const CURSOR = ProviderInstanceId.make("cursor_work");
const FAKE = ProviderInstanceId.make("claude_work");
const DEMAND = `demand:${"d".repeat(64)}`;
const THREAD = ThreadId.make("thread:usage");
const TITLE_INPUT = { cwd: "/workspace", message: "Name this thread", linkedContext: "" };

interface CursorRun {
  readonly status: "running" | "finished";
  readonly cancel: () => Promise<void>;
  readonly wait: () => Promise<RunResult>;
}

const finishedRun = (result: Partial<RunResult> | (() => Promise<RunResult>)): CursorRun => ({
  status: "running",
  cancel: async () => {},
  wait:
    typeof result === "function"
      ? result
      : () => Promise.resolve({ id: "run", status: "finished", ...result }),
});

const cursorSettings = Schema.decodeSync(CursorSettings)({ enabled: true });

const snapshotOf = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
  const snapshot: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "1970-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  return { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"];
};

const instanceOf = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  textGeneration: ProviderInstance["textGeneration"],
): ProviderInstance => ({
  instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: instanceId },
  displayName: undefined,
  enabled: true,
  snapshot: snapshotOf(instanceId, driver),
  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
  textGeneration,
});

/** Runs production Cursor text generation and a scripted provider through `TextGeneration` and SQLite. */
const makeHarness = Effect.fn(function* (options: {
  readonly send: (prompt: string) => Promise<CursorRun>;
  readonly fake?: ProviderInstance["textGeneration"];
  readonly record?: Effect.Effect<void, PersistenceSqlError>;
}) {
  let sandboxPolicy = false;
  const send = vi.fn(options.send);
  const cursorSdk = Layer.mock(CursorSdk.CursorSdk)({
    load: () =>
      ({
        Agent: {
          create: async () => ({ send, [Symbol.asyncDispose]: async () => {} }),
        },
      }) as unknown as ReturnType<CursorSdk.CursorSdk["Service"]["load"]>,
    loadSqlite: () =>
      ({
        SqliteLocalAgentStore: { open: async () => ({ dispose: async () => {} }) },
      }) as unknown as ReturnType<CursorSdk.CursorSdk["Service"]["loadSqlite"]>,
  });
  const fileSystem = FileSystem.layerNoop({
    exists: () => Effect.succeed(sandboxPolicy),
    makeTempDirectoryScoped: () => Effect.succeed("/isolated-text-generation"),
  });
  const cursor = yield* makeCursorTextGeneration(cursorSettings, { CURSOR_API_KEY: "key" }).pipe(
    Effect.provide(Layer.merge(fileSystem, cursorSdk)),
  );
  const instances = [
    instanceOf(CURSOR, ProviderDriverKind.make("cursor"), cursor),
    ...(options.fake
      ? [instanceOf(FAKE, ProviderDriverKind.make("claudeAgent"), options.fake)]
      : []),
  ];
  const written = yield* Queue.unbounded<void>();
  const repository = yield* TextGenerationUsageRepository.make;
  const service = yield* TextGeneration.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed(instances),
          getInstance: (id) =>
            Effect.succeed(instances.find((instance) => instance.instanceId === id)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused"),
        }),
        ProviderInstallationGate.layer,
        Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
        Layer.succeed(TextGenerationUsageRepository.TextGenerationUsageRepository, {
          record: (rows) =>
            (options.record ?? repository.record(rows)).pipe(
              Effect.tap(() => Queue.offer(written, undefined)),
            ),
        }),
      ),
    ),
  );
  const sql = yield* SqlClient.SqlClient;
  return {
    send,
    service,
    written,
    setSandboxPolicy: (present: boolean) => {
      sandboxPolicy = present;
    },
    rows: sql`
      SELECT driver, provider_instance_id, operation, model, thread_id, demand_id,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, outcome, error_detail
      FROM text_generation_usage ORDER BY usage_id
    `,
  };
});

const attributed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(TextGenerationAttribution, { threadId: THREAD, demandId: DEMAND }),
  );

const unknownRow = (outcome: string, errorDetail: string | null) => ({
  driver: "cursor",
  provider_instance_id: CURSOR,
  operation: "generateThreadTitle",
  model: "composer-2",
  thread_id: THREAD,
  demand_id: DEMAND,
  input_tokens: null,
  cache_read_tokens: null,
  cache_write_tokens: null,
  output_tokens: null,
  outcome,
  error_detail: errorDetail,
});

const cursorTitle = { ...TITLE_INPUT, modelSelection: { instanceId: CURSOR, model: "composer-2" } };

describe("TextGeneration usage accounting", () => {
  it.effect("writes no row for a rejected preflight and one unknown row for an invalid reply", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        send: async () => finishedRun({ result: '{"title":123}' }),
      });

      harness.setSandboxPolicy(true);
      const rejected = yield* Effect.flip(
        attributed(harness.service.generateThreadTitle(cursorTitle)),
      );
      expect(rejected.detail).toContain("custom ~/.cursor/sandbox.json");
      expect(harness.send).not.toHaveBeenCalled();
      expect(yield* harness.rows).toEqual([]);

      harness.setSandboxPolicy(false);
      const invalid = yield* Effect.flip(
        attributed(harness.service.generateThreadTitle(cursorTitle)),
      );
      expect(invalid).toBeInstanceOf(TextGenerationError);
      expect(invalid.operation).toBe("generateThreadTitle");
      expect(invalid.detail).toBe("Cursor SDK returned invalid structured output.");
      expect(harness.send).toHaveBeenCalledTimes(2);
      expect(yield* harness.rows).toEqual([
        unknownRow("failed", "Cursor SDK returned invalid structured output."),
        unknownRow("failed", "Cursor SDK returned invalid structured output."),
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each([
    { name: "a valid reply", run: { result: '{"title":"Fix spinner"}' }, error: null },
    {
      name: "a run that ends with an error",
      run: { status: "error", result: '{"title":"Partial"}' },
      error: "Cursor SDK request finished with an error.",
    },
    {
      name: "a wait that rejects",
      run: () => Promise.reject(new Error("socket closed")),
      error: "Cursor SDK run failed.",
    },
  ] as const)("writes exactly one row after dispatch for $name", ({ run, error }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        send: async () => finishedRun(run as Partial<RunResult> | (() => Promise<RunResult>)),
      });
      const exit = yield* Effect.exit(attributed(harness.service.generateThreadTitle(cursorTitle)));
      if (error === null) {
        expect(exit).toEqual(Exit.succeed({ title: "Fix spinner" }));
      } else {
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ detail: error });
      }
      expect(yield* harness.rows).toEqual([
        unknownRow(error === null ? "succeeded" : "failed", error),
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each([true, false])(
    "keeps reported counts, measured zero and unknown nulls once (succeeds=%s)",
    (succeeds) =>
      Effect.gen(function* () {
        const reportingRunner: ProviderInstance["textGeneration"]["generateThreadTitle"] = () =>
          Effect.gen(function* () {
            (yield* OnDispatch)();
            (yield* TextGenerationUsageSink)([
              {
                model: "claude-haiku",
                inputTokens: 120,
                cacheReadTokens: 0,
                cacheWriteTokens: null,
                outputTokens: 0,
              },
            ]);
            return succeeds
              ? { title: "Measured" }
              : yield* new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: "Claude returned invalid structured output.",
                  retryable: false,
                });
          });
        const harness = yield* makeHarness({
          send: async () => finishedRun({}),
          fake: { generateThreadTitle: reportingRunner } as ProviderInstance["textGeneration"],
        });
        const exit = yield* Effect.exit(
          attributed(
            harness.service.generateThreadTitle({
              ...TITLE_INPUT,
              modelSelection: { instanceId: FAKE, model: "claude-haiku" },
            }),
          ),
        );
        expect(Exit.isSuccess(exit)).toBe(succeeds);
        if (!succeeds) {
          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
            detail: "Claude returned invalid structured output.",
            retryable: false,
          });
        }
        expect(yield* harness.rows).toEqual([
          {
            driver: "claudeAgent",
            provider_instance_id: FAKE,
            operation: "generateThreadTitle",
            model: "claude-haiku",
            thread_id: THREAD,
            demand_id: DEMAND,
            input_tokens: 120,
            cache_read_tokens: 0,
            cache_write_tokens: null,
            output_tokens: 0,
            outcome: succeeds ? "succeeded" : "failed",
            error_detail: succeeds ? null : "Claude returned invalid structured output.",
          },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each([
    {
      name: "fails",
      record: Effect.fail(new PersistenceSqlError({ operation: "recordTextGenerationUsage" })),
    },
    { name: "dies", record: Effect.die(new Error("disk gone")) },
  ])("returns the generation's own result when the ledger write $name", ({ record }) =>
    Effect.gen(function* () {
      const replies = ['{"title":"Fix spinner"}', '{"title":123}', '{"title":123}'];
      const harness = yield* makeHarness({
        send: async () => finishedRun({ result: replies.shift() ?? "" }),
        record,
      });

      const succeeded = yield* Effect.exit(harness.service.generateThreadTitle(cursorTitle));
      const failed = yield* Effect.exit(harness.service.generateThreadTitle(cursorTitle));

      expect(succeeded).toEqual(Exit.succeed({ title: "Fix spinner" }));
      expect(Exit.isFailure(failed) && failed.cause.reasons).toEqual([
        expect.objectContaining({
          _tag: "Fail",
          error: expect.objectContaining({
            detail: "Cursor SDK returned invalid structured output.",
          }),
        }),
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("stays interrupted and records a send the SDK accepts after interruption", () =>
    Effect.gen(function* () {
      let accept: (run: CursorRun) => void = () => {};
      let sent: () => void = () => {};
      const sendStarted = new Promise<void>((resolve) => {
        sent = resolve;
      });
      const cancel = vi.fn(async () => {});
      const harness = yield* makeHarness({
        send: () => {
          sent();
          return new Promise<CursorRun>((resolve) => {
            accept = resolve;
          });
        },
      });
      const fiber = yield* Effect.forkChild(
        attributed(harness.service.generateThreadTitle(cursorTitle)),
      );
      yield* Effect.promise(() => sendStarted);
      yield* Fiber.interrupt(fiber);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(yield* harness.rows).toEqual([]);

      accept({ ...finishedRun({}), cancel });
      yield* Queue.take(harness.written);
      expect(cancel).toHaveBeenCalledOnce();
      expect(yield* harness.rows).toEqual([unknownRow("interrupted", null)]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

const BACKUP = ProviderInstanceId.make("codex_backup");
const WEEKLY_LIMIT = new TextGenerationError({
  operation: "generateBranchName",
  detail:
    "Claude CLI command failed: You've hit your weekly limit · resets Dec 11, 2am (Europe/Kyiv)",
  retryable: false,
});
const limitError = (detail: string) =>
  new TextGenerationError({ operation: "generateBranchName", detail, retryable: false });
const storedLimits = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  return yield* store.getUsageLimitedProviderInstances(yield* DateTime.now, () => false);
});

/** A Claude account that may be out of usage, and a Codex account that can take its calls. */
const makeLimitHarness = Effect.fn(function* (options: {
  readonly backup: boolean;
  readonly auto?: boolean;
  readonly credit?: "confirmed" | "unconfirmed";
  readonly extraUsageOnly?: boolean;
  readonly googleAuth?: "gemini-api-key" | "agent-platform";
  readonly model?: string;
}) {
  const calls: Array<ProviderInstanceId> = [];
  const creditRequirements: boolean[] = [];
  const refusals = new Map<ProviderInstanceId, TextGenerationError>();
  const runner = (instanceId: ProviderInstanceId) =>
    ({
      generateBranchName: (input) =>
        Effect.gen(function* () {
          creditRequirements.push(yield* TextGenerationRequiresApiCredit);
          calls.push(instanceId);
          const refusal = refusals.get(instanceId);
          if (refusal) return yield* refusal;
          return { branch: `from-${input.modelSelection.instanceId}` };
        }),
    }) as ProviderInstance["textGeneration"];
  const driver = ProviderDriverKind.make(options.googleAuth ? "antigravity" : "claudeAgent");
  const instances = [
    instanceOf(FAKE, driver, runner(FAKE)),
    ...(options.backup
      ? [instanceOf(BACKUP, ProviderDriverKind.make("codex"), runner(BACKUP))]
      : []),
  ];
  const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
  if (options.extraUsageOnly) {
    snapshots[0] = {
      ...snapshots[0]!,
      usageLimits: {
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        usageAllowed: false,
        windows: [],
        credits: { unlimited: true },
      },
    };
  }
  if (options.googleAuth) {
    snapshots[0] = {
      ...snapshots[0]!,
      auth: { status: "authenticated", type: options.googleAuth, funding: "included" },
    };
  }
  const creditBalance = options.credit
    ? yield* ApiCreditBalance.make.pipe(
        Effect.provide(Layer.merge(layerNoSpend(), SqlitePersistence.layerMemory)),
      )
    : undefined;
  if (creditBalance) {
    yield* creditBalance.configure(FAKE, {
      linkedPlanInstanceId: FAKE,
      grantUsd: 200,
      cycleEnd: "2099-01-01T00:00:00.000Z",
    });
    if (options.credit === "confirmed")
      yield* confirmTestBilling(
        creditBalance,
        FAKE,
        "generation-fixture",
        "2099-01-01T00:00:00.000Z",
      );
    const payPerUse = yield* creditBalance.snapshot(FAKE);
    expect(payPerUse?.balanceState).toBe("available");
    expect(payPerUse?.unattested === true).toBe(options.credit === "unconfirmed");
    snapshots[0] = { ...snapshots[0]!, ...(payPerUse ? { payPerUse } : {}) };
  }
  const service = yield* TextGeneration.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed(instances),
          getInstance: (id) =>
            Effect.succeed(instances.find((instance) => instance.instanceId === id)),
        }),
        creditBalance
          ? Layer.succeed(ApiCreditBalance.ApiCreditBalance, creditBalance)
          : Layer.empty,
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(snapshots),
          refreshInstance: () => Effect.die("text routing must not probe an account"),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [FAKE]: {
              driver,
              config: options.googleAuth ? { authMethod: options.googleAuth } : {},
            },
            ...(options.backup
              ? { [BACKUP]: { driver: ProviderDriverKind.make("codex"), config: {} } }
              : {}),
          },
        }),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused"),
        }),
        ProviderInstallationGate.layer,
        Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
        Layer.mock(TextGenerationUsageRepository.TextGenerationUsageRepository)({
          record: () => Effect.void,
        }),
      ),
    ),
  );
  const branch = service.generateBranchName({
    cwd: "/workspace",
    message: "Add usage routing",
    modelSelection: {
      instanceId: FAKE,
      model: options.model ?? "claude-haiku",
      ...(options.auto ? { quotaAwareAuto: true } : {}),
    },
  });
  return {
    calls,
    creditRequirements,
    branch,
    refuse: (instanceId = FAKE, error = WEEKLY_LIMIT) => {
      refusals.set(instanceId, error);
    },
  };
});

describe("TextGeneration usage limits", () => {
  it.effect.each([
    { backup: false, expected: [] },
    { backup: true, credit: "unconfirmed", expected: [BACKUP] },
    { backup: true, credit: "confirmed", expected: [FAKE] },
  ] as const)(
    "avoids Claude extra usage without a reset window ($credit, backup $backup)",
    (scenario) =>
      Effect.gen(function* () {
        const harness = yield* makeLimitHarness({ ...scenario, extraUsageOnly: true });
        const result = yield* Effect.result(harness.branch);
        expect(harness.calls).toEqual(scenario.expected);
        expect(harness.creditRequirements).toEqual(scenario.expected.map((id) => id === FAKE));
        expect(result._tag).toBe(scenario.expected.length ? "Success" : "Failure");
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
      ),
  );
  it.effect("does not send automatic branch names through a metered Google login", () =>
    Effect.gen(function* () {
      for (const googleAuth of ["gemini-api-key", "agent-platform"] as const) {
        const harness = yield* makeLimitHarness({
          backup: false,
          googleAuth,
          model: "gemini-4-neon",
        });
        const error = yield* Effect.flip(harness.branch);
        expect(error.detail).toContain("Automatic Gemini calls");
        expect(harness.calls).toEqual([]);
      }
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );
  it.effect(
    "a fresh weekly refusal moves branch naming off the account even with an available grant",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLimitHarness({ backup: true, credit: "confirmed" });
        harness.refuse();
        expect(yield* harness.branch).toEqual({ branch: `from-${BACKUP}` });
        expect(harness.calls).toEqual([FAKE, BACKUP]);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
      ),
  );

  it.effect.each(["confirmed", "unconfirmed"] as const)(
    "passes a stored plan refusal only to a locally approved credit account (%s)",
    (credit) =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: FAKE,
          refusedAt: yield* DateTime.now,
        });
        const harness = yield* makeLimitHarness({ backup: true, credit });
        yield* harness.branch;
        expect(harness.calls).toEqual([credit === "confirmed" ? FAKE : BACKUP]);
        expect(harness.creditRequirements).toEqual([credit === "confirmed"]);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
      ),
  );

  it.effect("dispatches an Auto branch name to the account selected from cached usage", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const harness = yield* makeLimitHarness({ backup: true, auto: true }).pipe(
        Effect.provide(
          Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
            availability: (request) => {
              expect(request.cachedOnly).toBe(true);
              expect(request.background).toBe(true);
              expect(request.workClass).toBe("text");
              requests.push(request.cwd!);
              return Effect.succeed({
                kind: "ready",
                selection: { instanceId: BACKUP, model: "codex-mini" },
                driver: ProviderDriverKind.make("codex"),
                entitlement: null,
                onCredits: false,
              });
            },
          }),
        ),
      );
      expect(yield* harness.branch).toEqual({ branch: `from-${BACKUP}` });
      expect(requests).toEqual(["/workspace"]);
      expect(harness.calls).toEqual([BACKUP]);
    }),
  );

  it.effect("Auto leaves the anchor untouched when cached usage cannot establish a route", () =>
    Effect.gen(function* () {
      const harness = yield* makeLimitHarness({ backup: true, auto: true }).pipe(
        Effect.provide(
          Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
            availability: () => Effect.succeed({ kind: "unknown" }),
          }),
        ),
      );
      expect((yield* Effect.flip(harness.branch)).detail).toContain("cached usage");
      expect(harness.calls).toEqual([]);
    }),
  );

  it.effect("skips an account a chat already found out of usage", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* store.recordUsageLimitRefusal({
        providerInstanceId: FAKE,
        refusedAt: yield* DateTime.now,
      });
      const harness = yield* makeLimitHarness({ backup: true });

      expect(yield* harness.branch).toEqual({ branch: `from-${BACKUP}` });
      expect(harness.calls).toEqual([BACKUP]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect("moves a refused call to another account and keeps the refused one held", () =>
    Effect.gen(function* () {
      const harness = yield* makeLimitHarness({ backup: true });
      harness.refuse();

      expect(yield* harness.branch).toEqual({ branch: `from-${BACKUP}` });
      expect(yield* harness.branch).toEqual({ branch: `from-${BACKUP}` });
      expect(harness.calls).toEqual([FAKE, BACKUP, BACKUP]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect("holds every account that refuses, and gives up after one retry", () =>
    Effect.gen(function* () {
      const harness = yield* makeLimitHarness({ backup: true });
      const backupLimit = limitError("Codex CLI command failed: You've hit your usage limit.");
      harness.refuse();
      harness.refuse(BACKUP, backupLimit);

      expect(yield* Effect.flip(harness.branch)).toBe(backupLimit);
      expect(harness.calls).toEqual([FAKE, BACKUP]);
      expect([...(yield* storedLimits).keys()].toSorted()).toEqual([BACKUP, FAKE].toSorted());
      yield* Effect.flip(harness.branch);
      expect(harness.calls).toEqual([FAKE, BACKUP]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect("leaves a rate-limited account in rotation", () =>
    Effect.gen(function* () {
      const harness = yield* makeLimitHarness({ backup: true });
      const rateLimit = limitError("Claude CLI command failed: You've hit your rate limit.");
      harness.refuse(FAKE, rateLimit);

      expect(yield* Effect.flip(harness.branch)).toBe(rateLimit);
      expect(harness.calls).toEqual([FAKE]);
      expect((yield* storedLimits).size).toBe(0);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect("holds only the model family a model limit names", () =>
    Effect.gen(function* () {
      const harness = yield* makeLimitHarness({ backup: true, model: "claude-opus-4-5" });
      harness.refuse(FAKE, limitError("Claude CLI command failed: You've hit your Opus limit."));

      expect(yield* harness.branch).toEqual({ branch: `from-${BACKUP}` });
      expect((yield* storedLimits).get(FAKE)).toEqual([
        expect.objectContaining({ modelScope: "opus", resetAt: null }),
      ]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect("returns the provider's own refusal when no other account can take the call", () =>
    Effect.gen(function* () {
      const harness = yield* makeLimitHarness({ backup: false });
      harness.refuse();

      expect(yield* Effect.flip(harness.branch)).toBe(WEEKLY_LIMIT);
      expect(harness.calls).toEqual([FAKE]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect(
    "never falls back to a pay-per-use Claude account when the selected account hits a limit",
    () =>
      Effect.gen(function* () {
        const paidId = ProviderInstanceId.make("claude_api");
        const calls: Array<ProviderInstanceId> = [];
        const runner = (instanceId: ProviderInstanceId, fail?: TextGenerationError) =>
          ({
            generateBranchName: (input) =>
              Effect.suspend(() => {
                calls.push(instanceId);
                return fail
                  ? Effect.fail(fail)
                  : Effect.succeed({ branch: `from-${input.modelSelection.instanceId}` });
              }),
          }) as ProviderInstance["textGeneration"];
        const instances = [
          instanceOf(FAKE, ProviderDriverKind.make("claudeAgent"), runner(FAKE, WEEKLY_LIMIT)),
          instanceOf(paidId, ProviderDriverKind.make("claudeAgent"), runner(paidId)),
        ];
        const paidSnapshot = {
          ...(yield* instances[1]!.snapshot.getSnapshot),
          billingKind: "payPerUse" as const,
          payPerUse: {
            balanceState: "available" as const,
            linkedPlanInstanceId: FAKE,
            grantUsd: 200,
            meteringStartedAt: "2026-11-01T00:00:00.000Z",
            unpricedUsage: false,
            cycleStart: "2026-11-01T00:00:00.000Z",
            cycleEnd: "2026-12-01T00:00:00.000Z",
            estimatedRemainingUsd: 200,
            checkedAt: "2026-11-08T00:00:00.000Z",
            spendUsd: 0,
            spendSource: "metered" as const,
          },
        };
        const fakeSnapshot = yield* instances[0]!.snapshot.getSnapshot;
        const service = yield* TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((instance) => instance.instanceId === id)),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([fakeSnapshot, paidSnapshot]),
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [FAKE]: { driver: ProviderDriverKind.make("claudeAgent"), config: {} },
                  [paidId]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { billingKind: "payPerUse" },
                  },
                },
              }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.mock(TextGenerationUsageRepository.TextGenerationUsageRepository)({
                record: () => Effect.void,
              }),
            ),
          ),
        );
        const err = yield* Effect.flip(
          service.generateBranchName({
            cwd: "/workspace",
            message: "Add usage routing",
            modelSelection: { instanceId: FAKE, model: "claude-haiku" },
          }),
        );
        expect(err).toBe(WEEKLY_LIMIT);
        expect(calls).toEqual([FAKE]);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
      ),
  );
});
