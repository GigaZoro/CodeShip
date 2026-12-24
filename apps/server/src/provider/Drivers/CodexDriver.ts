import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { CodexSettings } from "@t3tools/contracts/settings";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { unansweredFundingProbe } from "../autoProbe.ts";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as ProviderLoginHome from "../providerLoginHome.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createCodexAdapterV2,
  type CodexAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeCodexConsumeResetCredit } from "../codexResetCredit.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { makeCodexShellEnvironment } from "../codexShellEnvironment.ts";
import {
  makeCodexSetSkillEnabled,
  checkCodexProviderStatus,
  codexWorkspaceFunding,
  CODEX_NOT_FOUND_MESSAGE,
  makeCodexAppServerHelper,
  makeUnavailableCodexProvider,
  makePendingCodexProvider,
  probeCodexUsageLimits,
  resolveOwnedCodexMaintenance,
  runCodexCli,
  withCodexAppServerClient,
  makeCodexSkillsProbe,
} from "../CodexProvider.ts";
import {
  privateMcpSignInArgs,
  resolveCodexLaunchArgs,
  withPrivateMcpSignIns,
} from "../codexLaunchArgs.ts";
import { makeCodexMcpManagement } from "../CodexMcp.ts";
import { makeCodexPluginManagement } from "../CodexPlugins.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  materializeCodexShadowHome,
  codexHomeLaunchArgs,
} from "./CodexHomeLayout.ts";
import { makeCodexCliAuth } from "./CodexCliAuth.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const DEFAULT_BINARY_PATH = decodeCodexSettings({}).binaryPath;

const DRIVER_KIND = ProviderDriverKind.make("codex");

/** Both setup modes must expose Codex's account capabilities. */
type CodexProviderInstance = ProviderInstance & {
  readonly personalSkillsDirectory: string;
  readonly setSkillEnabled: NonNullable<ProviderInstance["setSkillEnabled"]>;
  readonly shellEnvironment: NonNullable<ProviderInstance["shellEnvironment"]>;
};
const CODEX_STANDALONE_HOME_PATTERN = /^(.*)\/packages\/standalone\//is;

function codexStandaloneHome(commandPath: string): string | null {
  // Slash replacement preserves indices; Unicode lowercasing can change the path length.
  const match = CODEX_STANDALONE_HOME_PATTERN.exec(commandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  const home = match[1]!;
  // Keep root separators: `C:` is drive-relative, and an empty home is not `/`.
  const isRoot = home === "" || /^[a-z]:$/i.test(home);
  return commandPath.slice(0, home.length + (isRoot ? 1 : 0));
}

// Standalone updates locate their install through CODEX_HOME. Account and auth-overlay
// homes can share an executable, so only the updater uses the executable's owning home.
function makeCodexMaintenanceResolver(sharedHomePath: string) {
  return makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => codexStandaloneHome(commandPath) !== null,
      requiresCommandPath: true,
      env: (context) => ({
        CODEX_HOME:
          codexStandaloneHome(context.realCommandPath) ??
          codexStandaloneHome(context.resolvedCommandPath) ??
          sharedHomePath,
      }),
    },
  });
}

// `codex update` installs this channel's release, which can lag npm's latest tag.
const CODEX_NATIVE_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CodexNativeRelease = Schema.Struct({ tag_name: Schema.String });

function withCodexNativeLatestVersion(
  capabilities: ProviderMaintenanceCapabilities,
  http: HttpClient.HttpClient,
): ProviderMaintenanceCapabilities {
  if (capabilities.update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: CODEX_NATIVE_CHANNEL,
    lookupLatestVersion: http.get(CODEX_NATIVE_CHANNEL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(CodexNativeRelease)),
      Effect.map((release) => /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] ?? null),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  };
}

export type CodexDriverEnv =
  | CodexAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSettingsService
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation
  | CodexManagedTokenBroker.CodexManagedTokenBroker;

export const CodexDriver: ProviderDriver<
  CodexSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
    // An added account without a home of its own signs in under codexAccountShadowHomePath.
    privateAccountHomes: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: Effect.fn("CodexDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    if (config.setupMode === "managed")
      return (yield* makeManagedCodexProvider({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      })) satisfies CodexProviderInstance;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const serverConfig = yield* ServerConfig.ServerConfig;
    const { stateDir } = serverConfig;
    const platform = yield* HostProcess.Platform;
    const { layout: baseLayout, bindingKey: credentialKey } = yield* ProviderLoginHome.codexBinding(
      config,
      instanceId,
      stateDir,
      processEnv,
    );
    const loginHomes = yield* ProviderLoginHome.make({
      driver: DRIVER_KIND,
      instanceId,
      bindingKey: credentialKey,
      generation: config.loginGeneration,
    });
    const forLoginHome = (home: string) => ({
      ...baseLayout,
      mode: "authOverlay" as const,
      effectiveHomePath: home,
    });
    const homeLayout = loginHomes.activeHome ? forLoginHome(loginHomes.activeHome) : baseLayout;
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const stampBaseIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const canLogout = homeLayout.mode === "authOverlay";
    // The default path means this machine's Codex: `codex` on PATH, else T3.CodeShip's own copy.
    const usesDefaultBinary = config.binaryPath === DEFAULT_BINARY_PATH;
    const stampIdentity: typeof stampBaseIdentity = (draft) =>
      stampBaseIdentity({
        ...draft,
        setup: { ...draft.setup, canInstall: usesDefaultBinary, canAuthenticate: true },
        // The default instance uses the Codex CLI's own login, which a terminal shares.
        auth: { ...draft.auth, canLogout },
      });
    // An added account's MCP sign-ins stay in its own shadow home.
    const privateMcpSignIns = homeLayout.mode === "authOverlay";
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      homePath: homeLayout.effectiveHomePath ?? "",
      launchArgs: codexHomeLaunchArgs(pathService, homeLayout, config.launchArgs),
    } satisfies CodexSettings;
    const codexOnPath = CodexInstallation.resolveExternalCodexPath(
      installation.managedDirectory,
      processEnv,
    ).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const binaryPathFrom = <R>(
      ownCopy: () => Effect.Effect<
        CodexInstallation.CodexExecutable,
        CodexInstallation.CodexInstallationError,
        R
      >,
    ) =>
      usesDefaultBinary
        ? codexOnPath.pipe(
            Effect.flatMap((found) =>
              found === null
                ? Effect.map(ownCopy(), (codex) => codex.executablePath)
                : Effect.succeed(DEFAULT_BINARY_PATH),
            ),
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "install",
                  detail: CODEX_NOT_FOUND_MESSAGE,
                  retryable: false,
                  cause,
                }),
            ),
          )
        : Effect.succeed(effectiveConfig.binaryPath);
    const resolveBinaryPath = binaryPathFrom(() => installation.resolve());
    // A lease keeps T3.CodeShip's copy from being removed under a running session or sign-in.
    const acquireBinaryPath = binaryPathFrom(() => installation.acquire());
    const maintenanceFor = (binaryPath: string) =>
      resolveProviderMaintenanceCapabilitiesEffect(
        makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
        {
          binaryPath,
          env: processEnv,
          npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
        },
      );
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      (usesDefaultBinary
        ? codexOnPath.pipe(
            Effect.flatMap((found) =>
              found === null
                ? resolveOwnedCodexMaintenance(installation)
                : maintenanceFor(DEFAULT_BINARY_PATH),
            ),
          )
        : maintenanceFor(effectiveConfig.binaryPath)
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );
    const resolveMaintenance: typeof resolveInstallation = (options) =>
      resolveInstallation(options).pipe(
        Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, httpClient)),
      );

    const orchestrationAdapter = yield* createCodexAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: {
          ...config,
          homePath: homeLayout.sharedHomePath,
          shadowHomePath: homeLayout.mode === "authOverlay" ? homeLayout.effectiveHomePath! : "",
        },
      },
      {
        bindUsageLimits: Effect.suspend(() => snapshot.bindUsageLimits),
        // The probe reads a rejected login as signed out, which moves the run to another account.
        onAuthenticationFailed: Effect.suspend(() => snapshot.refresh).pipe(
          Effect.ignoreCause({ log: true }),
        ),
        models: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((value) => value.models),
        ),
        compatibility: installation.compatibility,
        resolveBinaryPath: acquireBinaryPath,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Codex orchestration adapter.",
            cause,
          }),
      ),
    );

    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.zipWith(
          effectiveConfig.enabled
            ? resolveBinaryPath.pipe(
                Effect.matchEffect({
                  onFailure: () =>
                    installation.installedManagedVersion.pipe(
                      Effect.flatMap((version) =>
                        makeUnavailableCodexProvider(effectiveConfig, version),
                      ),
                    ),
                  onSuccess: (binaryPath) =>
                    checkCodexProviderStatus(
                      { ...effectiveConfig, binaryPath },
                      undefined,
                      processEnv,
                    ),
                }),
              )
            : checkCodexProviderStatus(effectiveConfig, undefined, processEnv),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
          { concurrent: true },
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );
    const codexHelper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const checkUsageLimits = probeCodexUsageLimits({
      helper: codexHelper,
      codexSettings: effectiveConfig,
      environment: processEnv,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      readsUsageOnRefresh: true,
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
        ),
      checkProvider,
      checkUsageLimits,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
      undefined,
      resolveBinaryPath,
    );
    const probeSkills = yield* makeCodexSkillsProbe(codexHelper).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            acquireBinaryPath.pipe(
              Effect.flatMap((binaryPath) =>
                probeSkills({
                  binaryPath,
                  homePath: effectiveConfig.homePath,
                  launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
                  cwd,
                  environment: processEnv,
                }),
              ),
              Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv)),
              Effect.scoped,
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, pathService),
            ),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills })),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    const openClientIn = (
      homePath: string,
      { plugins = "off", cwd = process.cwd() }: { plugins?: "off" | "sync"; cwd?: string } = {},
    ) =>
      acquireBinaryPath.pipe(
        Effect.flatMap((binaryPath) =>
          withCodexAppServerClient({
            binaryPath,
            homePath,
            launchArgs: withPrivateMcpSignIns(
              resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              privateMcpSignIns,
            ),
            plugins,
            cwd,
            environment: processEnv,
          }),
        ),
        Effect.map(({ client }) => client),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    const openAppServerClient = openClientIn(effectiveConfig.homePath);
    // Plugins can bring MCP servers, so both settings pages need them.
    const openPluginClient = openClientIn(effectiveConfig.homePath, { plugins: "sync" });
    const plugins = yield* makeCodexPluginManagement({ instanceId, openClient: openPluginClient });
    const mcp = yield* makeCodexMcpManagement({
      instanceId,
      openClient: openPluginClient,
      runCli: (args) =>
        resolveBinaryPath.pipe(
          Effect.flatMap((binaryPath) =>
            runCodexCli(
              {
                binaryPath,
                homePath: effectiveConfig.homePath,
                cwd: process.cwd(),
                environment: processEnv,
              },
              [...privateMcpSignInArgs(privateMcpSignIns), ...args],
            ),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

    const auth = yield* makeCodexCliAuth({
      instanceId,
      credentialKey,
      openClient: openAppServerClient,
      stageLogin: Effect.fn("CodexDriver.stageLogin")(function* (context) {
        const staged = yield* loginHomes.stage(context.flowId, context.bindingInstances);
        yield* materializeCodexShadowHome(forLoginHome(staged.home)).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not prepare the Codex sign-in home.",
              }),
          ),
        );
        return { openClient: openClientIn(staged.home), persist: staged.persist };
      }),
      canLogout,
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    // `subscribe` replays the current state first; skipping that replay when idle keeps a rebuild
    // to one probe without losing a sign-in that settled first. A later idle is a sign-out.
    yield* auth.controller.subscribe("codex-account-snapshot").pipe(
      Stream.zipWithIndex,
      Stream.filter(
        ([state, index]) =>
          !(index === 0 && state.phase === "idle") &&
          ["idle", "succeeded", "failed", "cancelled"].includes(state.phase),
      ),
      Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
      Effect.forkScoped,
    );

    const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
    // Auth overlays use effectiveHomePath; the continuation key would conflate them with shared homes.
    const consumeResetCredit = makeCodexConsumeResetCredit({
      instanceId,
      accountHome: accountKey,
      coordinator: resetCreditCoordinator,
      openClient: openAppServerClient,
      snapshot,
    });

    // `codex login` and `codex logout` rewrite auth.json outside T3.
    if (effectiveConfig.enabled) {
      yield* fileSystem.watch(accountKey).pipe(
        Stream.filter((event) => pathService.basename(event.path) === "auth.json"),
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() =>
          codexHelper.invalidateAll.pipe(
            Effect.andThen(snapshot.refresh),
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      fundingForWorkspace: (input) =>
        openClientIn(effectiveConfig.homePath, { cwd: input.cwd }).pipe(
          Effect.catchCause(unansweredFundingProbe("codex_client")),
          Effect.flatMap((client) => codexWorkspaceFunding(client, input, processEnv)),
          Effect.scoped,
        ),
      snapshotForCwd,
      consumeResetCredit,
      auth: auth.controller,
      plugins,
      // The account's shadow home links its skills folder here, which may not exist yet.
      personalSkillsDirectory: pathService.join(homeLayout.sharedHomePath, "skills"),
      setSkillEnabled: makeCodexSetSkillEnabled({ instanceId, openClient: openAppServerClient }),
      mcp,
      shellEnvironment: makeCodexShellEnvironment({
        instanceId,
        environment,
        openClient: openAppServerClient,
      }),
      orchestrationAdapter,
      textGeneration,
    } satisfies CodexProviderInstance;
  }),
};
