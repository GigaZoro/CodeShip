/**
 * No provider may report an account as signed out because its sign-in check got no answer. The sign-in
 * may still work, and a signed-out account loses its models and its turns.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderAuthStatus } from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  CodexSettings,
  type ServerSettingsError,
} from "@t3tools/contracts/settings";
import { acpRegistryProbeFailure } from "@t3tools/provider-acp-registry/testing";
import { CursorSettings } from "@t3tools/provider-cursor/settings";
import { checkCursorProviderStatus, CursorSdkCatalog } from "@t3tools/provider-cursor/testing";
import { FxSettings } from "@t3tools/provider-fx/settings";
import { checkFxProviderStatus } from "@t3tools/provider-fx/testing";
import { GrokSettings } from "@t3tools/provider-grok/settings";
import { checkGrokProviderStatus } from "@t3tools/provider-grok/testing";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import { checkKiroProviderStatus } from "@t3tools/provider-kiro/testing";
import { MuseSettings } from "@t3tools/provider-muse/settings";
import { checkMuseProviderStatus } from "@t3tools/provider-muse/testing";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import {
  checkOpenCodeProviderStatus,
  OpenCodeServerOwner,
  probeOpenCodeRuntime,
} from "@t3tools/provider-opencode/testing";
import { PiSettings } from "@t3tools/provider-pi/settings";
import { checkPiProviderStatus } from "@t3tools/provider-pi/testing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AcpErrors from "effect-acp/errors";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { DriverNetworkProbe } from "../orchestration-v2/NetworkProbe.ts";
import {
  encodeAntigravityCliToken,
  isAntigravitySignInRequiredError,
} from "./antigravityAuthSupport.ts";
import {
  makeAntigravitySignInCheck,
  resolveAntigravitySignInFailure,
} from "./antigravitySignInCheck.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import { checkCodexProviderStatus } from "./CodexProvider.ts";

/** Never answers. Each call lets a minute pass, which is longer than any driver's check waits. */
const unanswered = TestClock.adjust("1 minute").pipe(Effect.andThen(Effect.never));

const encoder = new TextEncoder();
const processHandle = (stdout: string | undefined) => {
  const answered = stdout === undefined ? unanswered : Effect.void;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_004),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(stdout === undefined),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(Effect.as(answered, Stream.succeed(encoder.encode(stdout ?? "")))),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

/** A CLI that reports its version, gives `answers` one at a time and leaves every other call open. */
const cli = (version: string, answers: ReadonlyArray<string> = []) => {
  const left = [...answers];
  return Effect.provideService(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() =>
        processHandle(
          ChildProcess.isStandardCommand(command) && command.args.includes("--version")
            ? version
            : left.shift(),
        ),
      ),
    ),
  );
};

const layerServices = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-unanswered-sign-in-" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

interface UnansweredCheck {
  readonly driver: string;
  /** What the driver reports for an account whose sign-in check nobody answered. */
  readonly authStatus: Effect.Effect<
    ServerProviderAuthStatus,
    ServerSettingsError | PlatformError.PlatformError,
    Layer.Success<typeof layerServices> | Scope.Scope
  >;
  /** The open item for a driver that still signs the account out. Its fix removes this. */
  readonly signsOut?: string;
}

const statusOf = (snapshot: { readonly auth: { readonly status: ServerProviderAuthStatus } }) =>
  snapshot.auth.status;

const temporaryHome = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "t3-unanswered-home-" }),
);

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const decodeFxSettings = Schema.decodeSync(FxSettings);
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);
const decodeKiroSettings = Schema.decodeSync(KiroSettings);
const decodePiSettings = Schema.decodeSync(PiSettings);
const decodeMuseSettings = Schema.decodeSync(MuseSettings);
const decodeGrokSettings = Schema.decodeSync(GrokSettings);

const checks: ReadonlyArray<UnansweredCheck> = [
  {
    driver: "codex",
    authStatus: checkCodexProviderStatus(decodeCodexSettings({}), () => unanswered, {}).pipe(
      Effect.map(statusOf),
    ),
  },
  {
    driver: "claudeAgent",
    authStatus: Effect.flatMap(temporaryHome, (home) =>
      checkClaudeProviderStatus(
        decodeClaudeSettings({}),
        () => Effect.timeout(unanswered, "25 seconds"),
        { HOME: home, CLAUDE_CONFIG_DIR: home },
      ),
    ).pipe(cli("2.1.0 (Claude Code)\n"), Effect.map(statusOf)),
  },
  {
    driver: "cursor",
    authStatus: checkCursorProviderStatus(decodeCursorSettings({ enabled: true }), {
      CURSOR_API_KEY: "saved-key",
    }).pipe(
      Effect.provideService(CursorSdkCatalog.CursorSdkCatalog, { read: () => unanswered }),
      Effect.map(statusOf),
    ),
  },
  {
    driver: "fx",
    authStatus: Effect.flatMap(temporaryHome, (home) =>
      checkFxProviderStatus(decodeFxSettings({ enabled: true }), { HOME: home }),
    ).pipe(cli("fx 0.0.15\n"), Effect.map(statusOf)),
  },
  {
    driver: "opencode",
    authStatus: Effect.gen(function* () {
      const settings = decodeOpenCodeSettings({
        enabled: true,
        serverUrl: "http://127.0.0.1:4096",
      });
      const version = probeOpenCodeRuntime({ ...settings, serverPassword: "" }).pipe(
        Effect.provideService(
          OpenCodeRuntime.OpenCodeRuntime,
          yield* OpenCodeRuntime.OpenCodeRuntime,
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => unanswered),
        ),
      );
      return yield* checkOpenCodeProviderStatus(
        settings,
        process.cwd(),
        version,
        Effect.succeed([]),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(OpenCodeRuntime.OpenCodeRuntime)({
            createOpenCodeSdkClient: () => ({}) as never,
          }),
          Layer.mock(OpenCodeServerOwner.OpenCodeServerOwner)({}),
        ),
      ),
      Effect.map(statusOf),
    ),
  },
  {
    // The runtime ends its own check after 15 seconds and then asks for a browser sign-in.
    driver: "antigravity",
    authStatus: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* temporaryHome;
      yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
      yield* fs.writeFileString(
        path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
        encodeAntigravityCliToken("saved-login"),
      );
      const { attempt } = yield* makeAntigravitySignInCheck;
      const signIn = yield* attempt({});
      yield* Effect.timeoutOption(unanswered, "15 seconds");
      const failure = yield* resolveAntigravitySignInFailure({
        cause: new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: "No browser is available here",
        }),
        signIn,
        profileDirectory,
        authMethod: "oauth-personal",
        instanceId: ProviderInstanceId.make("antigravity"),
      });
      return isAntigravitySignInRequiredError(failure) ? "unauthenticated" : "unknown";
    }).pipe(
      Effect.provideService(DriverNetworkProbe, () => Effect.succeed(false)),
      Effect.scoped,
    ),
  },
  {
    driver: "kiro",
    authStatus: checkKiroProviderStatus(decodeKiroSettings({ enabled: true }), {}).pipe(
      cli("kiro-cli 2.0.0\n"),
      Effect.map(statusOf),
    ),
  },
  {
    driver: "pi",
    authStatus: checkPiProviderStatus(decodePiSettings({ enabled: true }), {}).pipe(
      cli("pi 0.80.0\n"),
      Effect.map(statusOf),
    ),
  },
  {
    driver: "muse",
    authStatus: Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const checking = yield* checkMuseProviderStatus(
        decodeMuseSettings({ enabled: true }),
        {},
        undefined,
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            Deferred.doneUnsafe(asked, Effect.void);
          }),
      ).pipe(cli("muse 1.0.3\n"), Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("1 minute");
      return statusOf(yield* Fiber.join(checking));
    }),
  },
  {
    // An expired token first prints that nobody is signed in, and only a second check tells.
    driver: "grok",
    signsOut: "AB#20775",
    authStatus: checkGrokProviderStatus(decodeGrokSettings({ enabled: true }), {}).pipe(
      cli("grok 1.0.13\n", ["You are not authenticated.\n"]),
      Effect.map(statusOf),
    ),
  },
  {
    driver: "acpRegistry",
    signsOut: "AB#20777",
    authStatus: Effect.timeoutOption(unanswered, "30 seconds").pipe(
      Effect.map(() =>
        acpRegistryProbeFailure(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Failed to refresh credentials: connect ETIMEDOUT",
          }),
        ).reason === "authentication_failed"
          ? "unauthenticated"
          : "unknown",
      ),
    ),
  },
];

describe("a sign-in check that gets no answer", () => {
  it.effect.each(checks)("does not sign the $driver account out", ({ authStatus, signsOut }) =>
    Effect.gen(function* () {
      const status = yield* authStatus;
      assert.isAbove(yield* Clock.currentTimeMillis, 0, "the check never waited for an answer");
      assert.strictEqual(
        status === "unauthenticated",
        signsOut !== undefined,
        signsOut === undefined
          ? "an unanswered check signed the account out"
          : `the account is kept now, so remove \`signsOut: "${signsOut}"\``,
      );
    }).pipe(
      // Windows would look the CLIs up on PATH and wrap the ones it finds.
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerServices),
    ),
  );

  it("covers every built-in driver", () => {
    assert.deepStrictEqual(
      new Set(checks.map(({ driver }) => driver)),
      new Set<string>(BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind)),
    );
  });
});
