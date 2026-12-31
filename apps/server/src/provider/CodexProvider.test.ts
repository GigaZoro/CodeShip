import { CodexSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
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
import { V2GetAccountResponse } from "effect-codex-app-server/schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import {
  applyPreferredCodexDefaultModel,
  checkCodexProviderStatus,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  makeCodexSkillsProbe,
  mapCodexModelCapabilities,
  probeCodexSkillsForCwd,
} from "./CodexProvider.ts";
import {
  codexAppServerLaunch,
  codexLaunchSyncsPlugins,
  PLUGIN_ENABLING_ARGS,
  type CodexAppServerLaunch,
} from "./testFixtures/codexPluginSync.ts";

interface FakeCodexRequest {
  readonly method: string;
  readonly params?:
    | {
        readonly cwds?: ReadonlyArray<string>;
        readonly forceReload?: boolean;
        readonly extraRoots?: ReadonlyArray<string>;
      }
    | undefined;
}

function makeFakeCodexAppServers(
  /** A result, "error" for a refusal or "hang" for no answer; anything else gets the default. */
  answer: (method: string) => unknown = () => undefined,
  codexHome = "/codex-home",
) {
  const helpers: Array<{
    readonly launch: CodexAppServerLaunch | undefined;
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<FakeCodexRequest>;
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
        launch: codexAppServerLaunch(command),
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<FakeCodexRequest>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const send = (message: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify(message)}\n`));
      const respond = (id: unknown, result: unknown) => send({ id, result });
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
              const frame = JSON.parse(line) as FakeCodexRequest & { readonly id?: number };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome,
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              helper.requests.push({ method: frame.method, params: frame.params });
              const result = answer(frame.method);
              if (result === "hang") return Effect.void;
              if (result === "error") {
                return send({ id: frame.id, error: { code: -32601, message: "unknown method" } });
              }
              if (result !== undefined) return respond(frame.id, result);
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

// Without NodeServices, whose process spawner would start the developer's own Codex.
const layerProbe = ServerConfig.layerTest("/server", { prefix: "t3-codex-probe-" }).pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
);
const decodeSettings = Schema.decodeSync(CodexSettings);
const decodeAccount = Schema.decodeUnknownSync(V2GetAccountResponse);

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
    assert.deepStrictEqual(
      helpers[0]!.requests.flatMap(({ method, params }) =>
        method === "skills/list" ? [params] : [],
      ),
      [
        { cwds: ["/alpha"], forceReload: true },
        { cwds: ["/beta"], forceReload: true },
      ],
    );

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
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
);

const apiKeyAnswers: Record<string, unknown> = {
  "account/read": { account: { type: "apiKey" }, requiresOpenaiAuth: true },
  "config/read": { config: {}, origins: {} },
  "model/list": { data: [] },
  "skills/extraRoots/set": {},
};

const codexModel = {
  id: "gpt-test",
  model: "gpt-test",
  displayName: "GPT Test",
  description: "Test model",
  hidden: false,
  isDefault: true,
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [],
};

const probes: ReadonlyArray<{
  readonly name: string;
  readonly probe: (launch: {
    readonly homePath: string;
    readonly launchArgs: string;
  }) => Effect.Effect<
    unknown,
    never,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
    | ServerConfig.ServerConfig
  >;
}> = [
  {
    name: "status check",
    probe: (launch) =>
      checkCodexProviderStatus(decodeSettings(launch), undefined, {}).pipe(Effect.orDie),
  },
  {
    name: "workspace skills read",
    probe: (launch) =>
      probeCodexSkillsForCwd({
        binaryPath: "codex",
        cwd: "/alpha",
        environment: {},
        ...launch,
      }).pipe(Effect.orDie),
  },
  {
    name: "reused skills helper",
    probe: (launch) =>
      makeCodexSkillsProbe().pipe(
        Effect.flatMap((read) =>
          read({ binaryPath: "codex", cwd: "/alpha", environment: {}, ...launch }),
        ),
        Effect.orDie,
      ),
  },
];

it.effect.each(probes)("starts Codex for a $name without its plugin sync", ({ probe }) =>
  Effect.gen(function* () {
    const launchWith = Effect.fn(function* (launchArgs: string) {
      const { helpers, spawner } = makeFakeCodexAppServers((method) => apiKeyAnswers[method]);
      yield* probe({ homePath: "/codex-home", launchArgs }).pipe(
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const launches = helpers.flatMap(({ launch }) => (launch ? [launch] : []));
      assert.strictEqual(launches.length, 1);
      return launches[0]!;
    });

    const { args, cwd } = yield* launchWith(
      "--enable plugins --enable=web_search -c features.plugins=true -c model=gpt-test",
    );
    assert.deepStrictEqual(args, [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      "--enable=web_search",
      "-c",
      "model=gpt-test",
      "-c",
      `projects={'${cwd}'={trust_level='trusted'}}`,
    ]);

    const syncs: Record<string, boolean> = {};
    for (const launchArgs of ["", ...PLUGIN_ENABLING_ARGS]) {
      const launch = yield* launchWith(launchArgs);
      syncs[launchArgs] = yield* codexLaunchSyncsPlugins(launch.args, launch.cwd);
    }
    assert.deepStrictEqual(
      syncs,
      Object.fromEntries(["", ...PLUGIN_ENABLING_ARGS].map((launchArgs) => [launchArgs, false])),
    );
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
);

const storedChatGptLogin = JSON.stringify({
  tokens: {
    id_token: `header.${Buffer.from(
      JSON.stringify({
        email: "same@example.test",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
      }),
    ).toString("base64url")}.sig`,
  },
});
const chatGptAccount = { type: "chatgpt", email: "same@example.test", planType: "pro" };

it.effect.each([
  { login: "a ChatGPT login", account: chatGptAccount, config: {}, lists: true },
  {
    login: "a ChatGPT login behind a custom endpoint",
    account: null,
    config: {},
    auth: storedChatGptLogin,
    lists: true,
  },
  { login: "an API key", account: { type: "apiKey" }, config: {}, lists: false },
  { login: "no login", account: null, config: {}, lists: false },
  {
    login: "a ChatGPT login in a folder with plugins off",
    account: chatGptAccount,
    config: { features: { plugins: false } },
    lists: false,
  },
])("reads downloaded plugin skills for $login: $lists", ({ account, config, auth, lists }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const codexHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
    const cache = path.join(codexHome, "plugins", "cache");
    const addFile = Effect.fn(function* (file: string, contents = "") {
      yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
      yield* fileSystem.writeFileString(file, contents);
    });
    const addPlugin = Effect.fn(function* (plugin: string, version: string, downloaded: boolean) {
      const folder = path.join(cache, plugin);
      yield* addFile(path.join(folder, version, "skills", "a", "SKILL.md"));
      if (downloaded) yield* addFile(path.join(folder, ".codex-remote-plugin-install.json"), "{}");
    });
    yield* addPlugin("openai-curated-remote/figma", "9.0.0", true);
    yield* addPlugin("openai-curated-remote/figma", "10.0.0", true);
    yield* addPlugin("openai-curated-remote/notion", "10.0.0", true);
    yield* addPlugin("openai-curated-remote/notion", "local", true);
    // Codex lists a plugin the user installed itself, and drops this curated one for the account's.
    yield* addPlugin("personal/notes", "1.0.0", false);
    yield* addPlugin("openai-curated/linear", "1.0.0", false);
    yield* addPlugin("openai-curated-remote/linear", "1.0.0", true);
    if (auth) yield* addFile(path.join(codexHome, "auth.json"), auth);

    const answers: Record<string, unknown> = {
      "account/read": { account, requiresOpenaiAuth: false },
      "config/read": { config, origins: {} },
      "skills/extraRoots/set": {},
    };
    const { helpers, spawner } = makeFakeCodexAppServers((method) => answers[method], codexHome);
    yield* probeCodexSkillsForCwd({ binaryPath: "codex", cwd: "/alpha", environment: {} }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    assert.deepStrictEqual(
      helpers[0]!.requests.flatMap(({ params }) => params?.extraRoots ?? []),
      lists
        ? [
            path.join(cache, "openai-curated-remote", "figma", "10.0.0", "skills"),
            path.join(cache, "openai-curated-remote", "linear", "1.0.0", "skills"),
            path.join(cache, "openai-curated-remote", "notion", "local", "skills"),
          ]
        : [],
    );
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
);

const bundled = (home: string, plugin: string) =>
  `${home}/plugins/cache/openai-bundled/${plugin}/1.0.0/skills/build/SKILL.md`;

it.effect.each([
  {
    name: "the account has its own",
    home: "/h",
    lists: ["visualize", "browser"],
  },
  {
    name: "the account has its own, on Windows",
    home: "C:/h",
    windows: true,
    lists: ["visualize", "browser"],
  },
  {
    name: "Codex refuses the account's",
    home: "/h",
    setRoots: "error",
    lists: ["sites", "visualize", "browser"],
  },
])("lists the bundled plugins $lists when $name", ({ home, windows, setRoots = {}, lists }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const codexHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
    const remote = path.join(codexHome, "plugins", "cache", "openai-curated-remote", "sites");
    yield* fileSystem.makeDirectory(path.join(remote, "2.0.0", "skills"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(remote, ".codex-remote-plugin-install.json"), "{}");

    const answers: Record<string, unknown> = {
      "account/read": { account: chatGptAccount, requiresOpenaiAuth: false },
      "config/read": { config: {}, origins: {} },
      "skills/extraRoots/set": setRoots,
      "skills/list": {
        data: [
          {
            cwd: "/alpha",
            errors: [],
            skills: ["sites", "visualize", "browser"].map((plugin) => ({
              name: plugin,
              path: windows ? bundled(home, plugin).replaceAll("/", "\\") : bundled(home, plugin),
              enabled: true,
              description: "",
              scope: "user",
            })),
          },
        ],
      },
    };
    const { spawner } = makeFakeCodexAppServers((method) => answers[method], codexHome);
    const skills = yield* probeCodexSkillsForCwd({
      binaryPath: "codex",
      cwd: "/alpha",
      environment: {},
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    assert.deepStrictEqual(
      skills.map(({ name }) => name),
      lists,
    );
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
);

it.effect("lists skills for a Codex CLI that cannot be told about downloaded plugins", () =>
  Effect.gen(function* () {
    const { spawner } = makeFakeCodexAppServers((method) =>
      method === "skills/list" ? undefined : "error",
    );
    const skills = yield* probeCodexSkillsForCwd({
      binaryPath: "codex",
      cwd: "/alpha",
      environment: {},
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    assert.deepStrictEqual(
      skills.map(({ name }) => name),
      ["skill-in-/alpha"],
    );
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
);

it.effect.each(["error", "hang"])(
  "keeps the account and models when Codex answers the skills read with %s",
  (skillsAnswer) =>
    Effect.gen(function* () {
      const askedForSkills = yield* Deferred.make<void>();
      const { spawner } = makeFakeCodexAppServers((method) => {
        if (method === "skills/list") {
          Deferred.doneUnsafe(askedForSkills, Effect.void);
          return skillsAnswer;
        }
        return method === "model/list" ? { data: [codexModel] } : apiKeyAnswers[method];
      });
      const status = yield* checkCodexProviderStatus(decodeSettings({}), undefined, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* Deferred.await(askedForSkills);
      yield* TestClock.adjust("1 minute");
      const snapshot = yield* Fiber.join(status);

      assert.deepStrictEqual(
        {
          auth: snapshot.auth.status,
          status: snapshot.status,
          models: snapshot.models.map(({ slug }) => slug),
          skills: snapshot.skills,
        },
        { auth: "authenticated", status: "ready", models: ["gpt-test"], skills: [] },
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
);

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
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      makeFakeCodexAppServers().spawner,
    ),
    Effect.provide(layerProbe),
  ),
);

it.effect("keeps Codex running while a check of its startup work is slow", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAppServers((method) =>
      method === "account/read" ? { account: null, requiresOpenaiAuth: true } : undefined,
    );
    const closed = yield* Deferred.make<void>();
    const checks = yield* Queue.unbounded<Deferred.Deferred<string>>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const handle = yield* codex.spawner.spawn(command);
        if (command._tag !== "StandardCommand" || command.command !== "pgrep") {
          yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
          return handle;
        }
        const members = yield* Deferred.make<string>();
        yield* Queue.offer(checks, members);
        return ChildProcessSpawner.makeHandle({
          ...handle,
          stdout: Stream.encodeText(Stream.fromEffect(Deferred.await(members))),
          exitCode: Effect.as(Deferred.await(members), ChildProcessSpawner.ExitCode(0)),
        });
      }),
    );
    yield* checkCodexProviderStatus(decodeSettings({}), undefined, {}).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const slowCheck = yield* Queue.take(checks);
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.succeed(slowCheck, "1\n2\n");
    yield* TestClock.adjust("500 millis");
    assert.isFalse(yield* Deferred.isDone(closed));
    const nextCheck = yield* Queue.take(checks);

    yield* Deferred.succeed(nextCheck, "");
    yield* Deferred.await(closed);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerProbe)),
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
