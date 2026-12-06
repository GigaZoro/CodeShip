import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "./DesktopClientSettings.ts";

const clientSettings: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  notificationMode: "notifications-and-sound",
  inAppNotificationsEnabled: true,
  appearanceContrast: 100,
  browserDefaultViewport: { _tag: "preset", width: 1024, height: 600, presetId: "nest-hub" },
  browserDefaultZoomFactor: 1.25,
  browserDefaultAppearance: "dark",
  browserRecordingFrameRate: 60,
  browserLinkTarget: "app",
  sideThreadOpenTarget: "main",
  browserAutoShowFloatingPreview: false,
  browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
  browserDefaultProfileId: "work",
  confirmQuit: "double-click",
  confirmThreadArchive: true,
  confirmThreadDelete: false,
  confirmThreadUnpin: false,
  diffFilesCollapsed: true,
  diffIgnoreWhitespace: true,
  diffLayout: "stacked",
  environmentIdentificationMode: "artwork",
  favorites: [],
  fontFamilyCode: "",
  fontFamilyComposer: "",
  fontFamilySans: "",
  fontFamilyTerminal: "",
  fontSizeCode: 13,
  fontSizeInterface: 16,
  fontSizePrompt: 14,
  fontSizeTerminal: 12,
  fontSmoothing: true,
  glassOpacity: 80,
  onboardingCompletedAt: null,
  motionLevel: "off",
  identityRail: "machine",
  machineAccentOverrides: { "environment-1": "#0369a1" },
  pauseContinuousIndicators: false,
  proactivePanelsEnabled: true,
  showSkillsInSlashMenu: false,
  providerModelPreferences: {},
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {
    "environment-1:/tmp/project-a": "separate",
  },
  sidebarThreadSortOrder: "created_at",
  sidebarGroupByProject: true,
  sidebarGroupByMachine: true,
  boringSidebarEnabled: false,
  boringSidebarMultilineRows: false,
  threadDetailsItems: {},
  sidebarWorkingShelfEnabled: false,
  loadBalancingEnabled: false,
  loadBalancingWeights: { "environment-1": 75, "environment-2": 0 },
  pullRequestMergeMethodOverrides: {},
  timestampFormat: "24-hour",
  wordWrap: true,
};

const decodeClientSettingsJson = Schema.decodeEffect(Schema.fromJsonString(ClientSettingsSchema));
function layer(baseDir: string) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
      ),
    ),
  );

  return DesktopClientSettings.layer.pipe(
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const withClientSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopClientSettings.DesktopClientSettings>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-client-settings-test-",
    });
    return yield* effect.pipe(Effect.provide(layer(baseDir)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("DesktopClientSettings", () => {
  it.effect("keeps newer client settings when saving a known setting", () =>
    withClientSettings(
      Effect.gen(function* () {
        const { clientSettingsPath, stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
        const fs = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        const futureSetting = { mode: "new" };
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(
          clientSettingsPath,
          JSON.stringify({ futureSetting, compactSidebarEnabled: true }),
        );

        const loaded = Option.getOrThrow(yield* settings.get);
        assert.notProperty(loaded, "futureSetting");
        yield* settings.set({ ...loaded, wordWrap: !loaded.wordWrap });
        const saved = JSON.parse(yield* fs.readFileString(clientSettingsPath));
        assert.deepInclude(saved, {
          futureSetting,
          wordWrap: !loaded.wordWrap,
        });
        assert.notProperty(saved, "compactSidebarEnabled");
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "reads migrated preferences through a read-only symlink target and retries persistence",
    () =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const dotfiles = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-read-only-settings-",
          });
          const targetPath = (yield* Path.Path).join(dotfiles, "client-settings.json");
          const original = JSON.stringify({
            sidebarGroupBy: "machine",
            timestampFormat: "12-hour",
          });
          yield* fileSystem.writeFileString(targetPath, original);
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.symlink(targetPath, environment.clientSettingsPath);
          let readOnly = true;
          const settings = yield* DesktopClientSettings.make.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fileSystem,
                writeFileString: (filePath, content, options) =>
                  Effect.suspend(() =>
                    readOnly && filePath.startsWith(`${targetPath}.`)
                      ? Effect.fail(
                          PlatformError.systemError({
                            _tag: "PermissionDenied",
                            module: "FileSystem",
                            method: "writeFileString",
                            pathOrDescriptor: filePath,
                          }),
                        )
                      : fileSystem.writeFileString(filePath, content, options),
                  ),
              }),
            ),
          );
          const migrated = yield* settings.get;
          assert.isTrue(Option.isSome(migrated));
          if (Option.isSome(migrated)) {
            assert.equal(migrated.value.sidebarGroupByMachine, true);
            assert.equal(migrated.value.timestampFormat, "12-hour");
          }
          assert.equal(yield* fileSystem.readFileString(targetPath), original);
          assert.deepEqual(yield* settings.get, migrated);
          const writeError = yield* settings.set(clientSettings).pipe(Effect.flip);
          assert.instanceOf(writeError, DesktopClientSettings.DesktopClientSettingsWriteError);
          readOnly = false;
          assert.deepEqual(yield* settings.get, migrated);
          assert.notProperty(
            JSON.parse(yield* fileSystem.readFileString(targetPath)),
            "sidebarGroupBy",
          );
          assert.equal(yield* fileSystem.readLink(environment.clientSettingsPath), targetPath);
        }),
      ),
  );
  it.effect.skipIf(!symlinksSupported)(
    "saves through a symlinked client settings file without replacing the link",
    () =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          const dotfiles = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-desktop-client-settings-dotfiles-",
          });
          const linkedSettingsPath = (yield* Path.Path).join(dotfiles, "client-settings.json");
          yield* fileSystem.writeFileString(linkedSettingsPath, "{}\n");
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.symlink(linkedSettingsPath, environment.clientSettingsPath);

          yield* settings.set(clientSettings);

          assert.equal(
            yield* fileSystem.readLink(environment.clientSettingsPath),
            linkedSettingsPath,
          );
          assert.deepEqual(
            yield* decodeClientSettingsJson(yield* fileSystem.readFileString(linkedSettingsPath)),
            clientSettings,
          );
        }),
      ),
  );

  it.effect("removes its temporary file when replacing the settings file fails", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "rename",
          pathOrDescriptor: environment.clientSettingsPath,
        });
        const settings = yield* DesktopClientSettings.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            rename: () => Effect.fail(cause),
          }),
        );

        const error = yield* settings.set(clientSettings).pipe(Effect.flip);

        assert.equal(error.operation, "replace-settings-file");
        assert.deepEqual(
          (yield* fileSystem.readDirectory(environment.stateDir)).filter((name) =>
            name.endsWith(".tmp"),
          ),
          [],
        );
      }),
    ),
  );

  it.effect.each([
    { label: "permission", reason: "PermissionDenied" },
    { label: "I/O", reason: "Unknown" },
  ] as const)("preserves saved preferences across $label read failures and retries", (failure) =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        const savedSettings = {
          ...clientSettings,
          onboardingCompletedAt: "2026-09-05T12:00:00.000Z",
        };
        yield* settings.set(savedSettings);
        const savedContents = yield* fileSystem.readFileString(environment.clientSettingsPath);
        const cause = PlatformError.systemError({
          _tag: failure.reason,
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: environment.clientSettingsPath,
        });
        let failRead = true;
        const retryableSettings = yield* DesktopClientSettings.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fileSystem,
              readFileString: (path) =>
                Effect.suspend(() =>
                  failRead ? Effect.fail(cause) : fileSystem.readFileString(path),
                ),
            }),
          ),
        );

        const error = yield* retryableSettings.get.pipe(Effect.flip);
        assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
        assert.equal(error.operation, "read-file");
        assert.equal(error.path, environment.clientSettingsPath);
        assert.strictEqual(error.cause, cause);
        assert.equal(
          yield* fileSystem.readFileString(environment.clientSettingsPath),
          savedContents,
        );

        failRead = false;
        assert.deepEqual(yield* retryableSettings.get, Option.some(savedSettings));
      }),
    ),
  );

  it.effect("loads lenient direct client settings documents", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `{
            // Matches server settings parsing.
            "timestampFormat": "24-hour",
          }\n`,
        );

        const persisted = yield* settings.get;
        assert.isTrue(Option.isSome(persisted));
        if (Option.isSome(persisted)) {
          assert.equal(persisted.value.timestampFormat, "24-hour");
        }
      }),
    ),
  );

  it.effect("loads legacy wrapped client settings documents", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `{
            "settings": {
              "sidebarGroupBy": "machine",
              "legacySidebarEnabled": true,
              "futureSetting": [0, false, null],
              "timestampFormat": "12-hour"
            }
          }\n`,
        );

        const persisted = yield* settings.get;
        assert.isTrue(Option.isSome(persisted));
        if (Option.isSome(persisted)) {
          assert.equal(persisted.value.timestampFormat, "12-hour");
          assert.equal(persisted.value.sidebarGroupByMachine, true);
          assert.equal(persisted.value.sidebarGroupByProject, false);
          const saved = yield* fileSystem.readFileString(environment.clientSettingsPath);
          assert.notProperty(JSON.parse(saved), "sidebarGroupBy");
          assert.notProperty(JSON.parse(saved), "legacySidebarEnabled");
          assert.deepInclude(JSON.parse(saved), { futureSetting: [0, false, null] });
          assert.deepEqual(yield* settings.get, persisted);
          assert.equal(yield* fileSystem.readFileString(environment.clientSettingsPath), saved);
        }
      }),
    ),
  );

  it.effect.each([
    { label: "malformed JSON", contents: "{not-json" },
    { label: "invalid legacy settings", contents: '{"settings":{"fontSizeCode":"large"}}' },
  ])("reports $label without treating the settings file as absent", (document) =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(environment.clientSettingsPath, document.contents);

        const error = yield* settings.get.pipe(Effect.flip);
        assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
        assert.equal(error.operation, "decode-document");
        assert.equal(error.path, environment.clientSettingsPath);
        assert.instanceOf(error.cause, Schema.SchemaError);
        assert.equal(
          yield* fileSystem.readFileString(environment.clientSettingsPath),
          document.contents,
        );
      }),
    ),
  );
});
