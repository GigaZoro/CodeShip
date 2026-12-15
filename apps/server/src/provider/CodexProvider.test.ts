import { CodexSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import type * as CodexClient from "effect-codex-app-server/client";
import {
  CodexAppServerRequestError,
  CodexAppServerSpawnError,
} from "effect-codex-app-server/errors";
import { V2GetAccountResponse } from "effect-codex-app-server/schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  applyPreferredCodexDefaultModel,
  checkCodexProviderStatus,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  makeCodexCatalogProbe,
  makeCodexSkillsProbe,
  mapCodexModelCapabilities,
  requestCodexChatGptModels,
  type CodexAppServerProviderSnapshot,
} from "./CodexProvider.ts";

function makeFakeCodexAppServers() {
  const helpers: Array<{
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    closed: boolean;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              helper.requests.push(frame.params);
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner };
}

it.effect("reuses one Codex skills helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a") =>
      probe({ binaryPath: "codex", homePath, cwd, environment: {} }).pipe(
        Effect.map((skills) => skills.map((skill) => skill.name)),
      );

    assert.deepStrictEqual(yield* read("/alpha"), ["skill-in-/alpha"]);
    assert.deepStrictEqual(yield* read("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { cwds: ["/alpha"], forceReload: true },
      { cwds: ["/beta"], forceReload: true },
    ]);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* read("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

const decodeSettings = Schema.decodeSync(CodexSettings);
const decodeAccount = Schema.decodeUnknownSync(V2GetAccountResponse);

it.effect.each([
  {
    account: { type: "amazonBedrock", usesCodexManagedCredentials: true },
    label: "Amazon Bedrock",
  },
  { account: { type: "gcp" }, label: "Google Cloud Vertex AI" },
])("reports $label as an authenticated metered Codex account", ({ account, label }) =>
  Effect.gen(function* () {
    const snapshot = yield* checkCodexProviderStatus(
      decodeSettings({}),
      () =>
        Effect.succeed({
          account: decodeAccount({ account, requiresOpenaiAuth: false }),
          version: "0.172.0",
          models: [],
          skills: [],
        }),
      {},
    );

    assert.deepEqual(snapshot.auth, {
      status: "authenticated",
      type: account.type,
      funding: "metered",
      label,
    });
    assert.strictEqual(snapshot.status, "ready");
    assert.strictEqual(snapshot.usageLimits?.unavailable?.reason, "unsupported");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("ranks qualified Codex models while preserving their wire ids", () => {
  const models = applyPreferredCodexDefaultModel([
    {
      slug: "openai.gpt-5.6-luna",
      name: "Luna",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    { slug: "openai.gpt-5.6-sol", name: "Sol", isCustom: false, capabilities: null },
  ]);
  assert.deepStrictEqual(
    models.filter((model) => model.isDefault).map((model) => model.slug),
    ["openai.gpt-5.6-sol"],
  );
});

it("ignores custom models that shadow a preferred slug", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-sol", name: "gpt-5.6-sol", isCustom: true, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(models.find((model) => model.isDefault)?.slug, "gpt-5.4");
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});

const probedSnapshot = (
  listing: Pick<CodexAppServerProviderSnapshot, "models" | "liveModelSlugs">,
  signedIn = true,
): CodexAppServerProviderSnapshot => ({
  account: decodeAccount(
    signedIn
      ? { account: { type: "gcp" }, requiresOpenaiAuth: false }
      : { account: null, requiresOpenaiAuth: true },
  ),
  version: "0.172.0",
  skills: [],
  ...listing,
});

const ASTRA = "gpt-6.3-astra";
const nothingProven = { liveSlugs: [], credentialsChanged: false, signedOut: false };
const proven = (fresh: {
  readonly liveSlugs: ReadonlySet<string>;
  readonly credentialsChanged: boolean;
  readonly signedOut: boolean;
}) => ({
  liveSlugs: [...fresh.liveSlugs],
  credentialsChanged: fresh.credentialsChanged,
  signedOut: fresh.signedOut,
});

it.effect.each([
  {
    listing: "Codex's live catalog",
    snapshot: probedSnapshot({ models: [], liveModelSlugs: new Set([ASTRA]) }),
    expected: { ...nothingProven, liveSlugs: [ASTRA] },
  },
  {
    listing: "the catalog Codex saved earlier",
    snapshot: probedSnapshot({ models: [], liveModelSlugs: new Set() }),
    expected: nothingProven,
  },
  {
    listing: "no catalog",
    snapshot: probedSnapshot({ models: undefined }),
    expected: nothingProven,
  },
  {
    listing: "a signed-out account",
    snapshot: probedSnapshot({ models: [] }, false),
    expected: { ...nothingProven, signedOut: true },
  },
  {
    listing: "Codex's live catalog while the sign-in changed",
    snapshot: probedSnapshot({ models: [], liveModelSlugs: new Set([ASTRA]) }),
    credentialsChange: true,
    expected: { ...nothingProven, credentialsChanged: true },
  },
  {
    listing: "a signed-out account while the sign-in changed",
    snapshot: probedSnapshot({ models: [] }, false),
    credentialsChange: true,
    expected: { ...nothingProven, credentialsChanged: true },
  },
])("reports what a rediscovery that probed $listing proves", (row) =>
  Effect.gen(function* () {
    let duringProbe: Effect.Effect<void> = Effect.void;
    const catalog = yield* makeCodexCatalogProbe(() => duringProbe.pipe(Effect.as(row.snapshot)));
    if (row.credentialsChange === true) duringProbe = catalog.credentialsChanged;
    const fresh = yield* catalog.rediscover(
      checkCodexProviderStatus(decodeSettings({}), catalog.probe, {}),
    );
    assert.deepEqual(proven(fresh), row.expected);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports a sign-out when Codex rejects the account's login", () =>
  Effect.gen(function* () {
    const catalog = yield* makeCodexCatalogProbe(() =>
      Effect.fail(
        new CodexAppServerRequestError({
          code: -32603,
          errorMessage: "workspace routing discovery unauthorized (401)",
        }),
      ),
    );
    const fresh = yield* catalog.rediscover(
      catalog
        .probe({ probeTimeoutMs: 1_000, binaryPath: "codex", cwd: "/" })
        .pipe(
          Effect.scoped,
          Effect.exit,
          Effect.as({ auth: { status: "unauthenticated" as const }, installed: true, models: [] }),
        ),
    );
    assert.deepEqual(proven(fresh), { ...nothingProven, signedOut: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports a Codex executable that cannot start as not installed", () =>
  Effect.gen(function* () {
    const catalog = yield* makeCodexCatalogProbe(() =>
      Effect.fail(new CodexAppServerSpawnError({ command: "codex", cause: new Error("ENOENT") })),
    );
    const fresh = yield* catalog.rediscover(
      checkCodexProviderStatus(decodeSettings({}), catalog.probe, {}),
    );
    assert.isFalse(fresh.installed);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { check: "never reached a probe", status: "unknown" as const },
  { check: "found no saved sign-in without asking Codex", status: "unauthenticated" as const },
])("proves nothing when the account check $check", ({ status }) =>
  Effect.gen(function* () {
    const catalog = yield* makeCodexCatalogProbe(() =>
      Effect.succeed(probedSnapshot({ models: [], liveModelSlugs: new Set([ASTRA]) }, false)),
    );
    yield* checkCodexProviderStatus(decodeSettings({}), catalog.probe, {});
    const fresh = yield* catalog.rediscover(
      Effect.succeed({ auth: { status }, installed: true, models: [] }),
    );
    assert.deepEqual(proven(fresh), nothingProven);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const listedModels = (astraEfforts: ReadonlyArray<string>) => ({
  data: [
    { model: ASTRA, efforts: astraEfforts },
    { model: "gpt-6-luna", efforts: ["low"] },
  ].map(({ model, efforts }) => ({
    model,
    displayName: model,
    isDefault: model === ASTRA,
    defaultReasoningEffort: efforts[0],
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
      reasoningEffort,
      description: "",
    })),
  })),
  nextCursor: null,
});
const savedAstra = { slug: ASTRA, efforts: ["high", "persistent"] };

it.effect.each([
  {
    refresh: "lands and the listing offers what it saved",
    fetchedAt: "1970-01-01T00:00:00.000Z",
    relists: [["high", "persistent"]],
    expected: { liveSlugs: [ASTRA], efforts: ["high", "persistent"] },
  },
  {
    refresh: "does not land",
    fetchedAt: "1969-12-31T23:59:59.000Z",
    relists: [["high", "persistent"]],
    expected: { liveSlugs: [], efforts: ["high"] },
  },
  {
    refresh: "lands from another client before this app-server's own",
    fetchedAt: "1970-01-01T00:00:00.000Z",
    relists: [["high"], ["high", "persistent"]],
    expected: { liveSlugs: [ASTRA], efforts: ["high", "persistent"] },
  },
  {
    refresh: "lands from another client and this app-server keeps its old listing",
    fetchedAt: "1970-01-01T00:00:00.000Z",
    relists: [["high"]],
    expected: { liveSlugs: [], efforts: ["high"] },
  },
  {
    refresh: "saves only another model",
    fetchedAt: "1970-01-01T00:00:00.000Z",
    saved: [{ slug: "gpt-6-luna", efforts: ["low"] }],
    relists: [["high"]],
    expected: { liveSlugs: ["gpt-6-luna"], efforts: ["high"] },
  },
])(
  "reports a ChatGPT model as live only when its online refresh $refresh",
  ({ fetchedAt, relists, expected, ...row }) =>
    Effect.gen(function* () {
      const listings = [["high"], ...relists];
      let requests = 0;
      const client = {
        request: () =>
          Effect.sync(() => listedModels(listings[Math.min(requests++, listings.length - 1)]!)),
      } as unknown as CodexClient.CodexAppServerClient["Service"];
      const listing = yield* requestCodexChatGptModels({
        client,
        codexHome: "/codex-home",
        spawnedAtMs: 0,
        deadlineMs: 60_000,
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("3 seconds");
      const result = yield* Fiber.join(listing);
      const descriptor = result?.models
        .find((model) => model.slug === ASTRA)
        ?.capabilities?.optionDescriptors?.find((option) => option.id === "reasoningEffort");
      assert.deepEqual(
        {
          liveSlugs: [...(result?.liveSlugs ?? [])],
          efforts:
            descriptor?.type === "select" ? descriptor.options.map((option) => option.id) : [],
        },
        expected,
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          FileSystem.layerNoop({
            readFileString: () =>
              Effect.succeed(
                JSON.stringify({
                  fetched_at: fetchedAt,
                  models: (row.saved ?? [savedAstra]).map((model) => ({
                    slug: model.slug,
                    supported_reasoning_levels: model.efforts.map((effort) => ({ effort })),
                  })),
                }),
              ),
          }),
          Path.layer,
        ),
      ),
    ),
);
