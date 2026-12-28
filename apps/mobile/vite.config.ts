import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import { defineConfig, normalizePath } from "vite-plus";
import "vite-plus/test/config";
import { TEST_MAX_WORKERS, TEST_TIMEOUT_MS } from "../../scripts/lib/test-workers.ts";

const reactTests = [
  "src/features/files/SourceFileSurface.test.tsx",
  "src/features/browser/LocalPreviewRouteScreen.test.tsx",
  "src/features/browser/PreviewStreamWebView.test.tsx",
  "src/features/threads/LinkedThreadSheet.test.tsx",
  "src/features/workflows/WorkflowStepCard.test.tsx",
  "src/features/threads/ThreadGuestShareSheet.test.tsx",
  "src/features/threads/useSubmitAfterNativeImages.test.tsx",
  "src/features/threads/git/GitBranchesSheet.test.tsx",
  "src/features/threads/git/GitConfirmSheet.test.tsx",
  "src/features/threads/git/GitCommitSheet.test.tsx",
  "src/features/threads/new-task-flow-provider.test.tsx",
  "src/features/threads/use-visible-working-duration-label.test.tsx",
  "src/features/threads/NewTaskRouteScreen.test.tsx",
  "src/features/layout/workspace/workspace-tabs-state.test.ts",
  "src/state/use-thread-pr.demand.test.tsx",
  "src/features/threads/git/GitBranchesSheet.occupancy.test.tsx",
  "src/features/threads/git/GitBranchesSheet.pagination.test.tsx",
  "src/features/files/useFileTreeEntries.test.tsx",
  "src/features/files/thread-file-navigator-pane.test.tsx",
  "src/features/files/source-file-document.test.ts",
  "src/features/projects/AddProjectScreen.test.ts",
  "src/lib/useMediaVideoPlayback.test.tsx",
  "src/features/pull-requests/usePullRequestEnvironmentFallback.test.tsx",
  "src/lib/filePreview.test.ts",
  "src/features/threads/thread-inspector-navigation.test.tsx",
  "src/features/threads/thread-subagent-group.test.tsx",
  "src/features/threads/floating-working-control.test.tsx",
  "src/features/threads/ThreadAgentsSheet.test.tsx",
  "src/features/diffs/nativeReviewDiffSurface.test.tsx",
  "src/features/pull-requests/usePullRequestDiff.test.tsx",
  "src/components/ProjectFavicon.test.tsx",
  "src/components/ui/Dialog.android.test.tsx",
  "src/components/ui/ListToggleRow.test.tsx",
  "src/features/pull-requests/usePullRequestList.test.tsx",
  "src/features/pull-requests/PullRequestInlineCommentScreen.test.tsx",
  "src/features/pull-requests/PullRequestFilterSearchScreen.test.tsx",
  "src/components/ui/AppBar.android.test.tsx",
  "src/components/ui/AndroidAnchoredMenu.android.test.tsx",
  "src/features/files/ZipArchiveView.test.tsx",
  "src/features/pull-requests/guide/useReviewGuide.test.tsx",
  "src/features/settings/SettingsServerControlsRouteScreen.test.tsx",
  "src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx",
  "src/features/settings/components/BranchNamingSettings.test.tsx",
  "src/features/settings/components/SettingsDragHandle.test.tsx",
  "src/features/threads/ThreadMarkdownImage.test.tsx",
  "src/components/ui/FilePreviewSession.test.tsx",
  "src/components/ComposerContextSheet.test.tsx",
  "src/features/threads/NeedsYouRowApproval.test.tsx",
  "src/features/threads/UsageLimitRecoveryCard.test.tsx",
  "src/features/threads/PendingUserInputCard.test.tsx",
  "src/features/threads/HtmlRenderWebView.test.tsx",
  "src/features/threads/NewTaskDraftRouteScreen.test.tsx",
  "src/native/NativeHeaderToolbar.test.tsx",
  "src/components/ComposerEditor.ios.test.tsx",
  "src/native/V5StackHeader.ios.test.tsx",
  "src/native/createV5StackNavigator.ios.test.tsx",
  "src/features/layout/useCollapsedSplitColumn.test.tsx",
  "src/native/useRetryingImageSource.test.tsx",
  "src/state/queries.debounce.test.tsx",
  "src/state/usage.test.tsx",
  "src/features/usage/UsageRouteScreen.test.tsx",
  "src/features/usage/ApiCreditBilling.test.tsx",
  "src/features/machines/MachinesRouteScreen.test.tsx",
  "src/state/environments.test.tsx",
  "src/state/use-selected-thread-git-state.test.tsx",
  "src/state/use-vcs-action-state.test.tsx",
  "src/features/terminal/useTerminalExitNavigation.test.tsx",
  "src/features/threads/use-thread-list-now.test.tsx",
  "src/features/threads/use-composer-command-menu.select.test.tsx",
  "src/features/threads/useSidebarRowThreadKey.test.tsx",
  "src/features/threads/useFailureAnnouncement.test.tsx",
  "src/features/threads/ThreadScreenHost.test.tsx",
  "src/features/threads/useThreadListV2.test.tsx",
  "src/features/home/home-list-options.test.tsx",
  "src/features/home/home-route-visibility.test.tsx",
  "src/features/layout/workspace/useSearchScrollRestoration.test.tsx",
  "src/features/connection/useRetryEnvironment.test.tsx",
  "src/features/connection/ConnectionsNewRouteScreen.test.tsx",
  "src/features/connection/LinkedEnvironmentsSection.test.tsx",
  "src/features/devices/device-stream.browser.test.ts",
  "src/features/keyboard/keyboardControllerState.test.tsx",
  "src/features/voice-input/useVoiceInputController.test.tsx",
];

const sourceRoot = `${normalizePath(NodeURL.fileURLToPath(new URL("./src", import.meta.url)))}/`;
const require = NodeModule.createRequire(import.meta.url);
const babel: {
  transformAsync: (
    code: string,
    options: Record<string, unknown>,
  ) => Promise<{ code?: string | null; map?: object | null } | null>;
} = require("@babel/core");
const babelConfig = require("./babel.config.js")({ cache: () => {} });
const testPlatform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";

export default defineConfig({
  test: {
    maxWorkers: TEST_MAX_WORKERS,
    hookTimeout: 60_000,
    testTimeout: TEST_TIMEOUT_MS,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["**/*.test.{ts,tsx,mjs}"],
          exclude: ["**/node_modules/**", ...reactTests],
          setupFiles: [
            "../../packages/shared/src/testing/longTempDir.ts",
            "../../packages/shared/src/testing/providerEnv.ts",
            "../../packages/shared/src/testing/gitEnv.ts",
            "../../packages/shared/src/testing/timeoutReport.ts",
            "../../packages/shared/src/testing/locale.ts",
          ],
        },
      },
      {
        extends: true,
        plugins: [
          {
            // Metro serves this script from what the app's build generates, which no test has.
            name: "mobile-preview-stream-stub",
            resolveId: (id) => (id === "@t3tools/mobile-preview-stream" ? `\0${id}` : undefined),
            load: (id) =>
              id === "\0@t3tools/mobile-preview-stream" ? `export default "";` : undefined,
          },
          {
            name: `mobile-release-react-compiler-${testPlatform}`,
            enforce: "pre",
            async transform(code, id) {
              if (
                !normalizePath(id).startsWith(sourceRoot) ||
                !/\.tsx?$/.test(id) ||
                /\.test\.tsx?$/.test(id)
              ) {
                return;
              }
              const result = await babel.transformAsync(code, {
                ...babelConfig,
                presets: babelConfig.presets.map(([name, options]: [string, object]) => [
                  require.resolve(name),
                  // Vite runs in Node; inline Babel helpers instead of Metro runtime imports.
                  { ...options, enableBabelRuntime: false },
                ]),
                filename: id,
                babelrc: false,
                configFile: false,
                sourceMaps: true,
                caller: {
                  name: "metro",
                  bundler: "metro",
                  platform: testPlatform,
                  isDev: false,
                  isServer: false,
                  isNodeModule: false,
                  supportsStaticESM: true,
                  supportsReactCompiler: true,
                },
              });
              if (result?.code) return { code: result.code, map: result.map };
            },
          },
        ],
        test: {
          name: "react",
          include: reactTests,
          // Native components mock React Native and render through react-dom in these tests.
          environment: "jsdom",
          setupFiles: [
            "../../packages/shared/src/testing/providerEnv.ts",
            "../../packages/shared/src/testing/gitEnv.ts",
            "../../packages/shared/src/testing/timeoutReport.ts",
            "../../packages/shared/src/testing/locale.ts",
          ],
        },
      },
    ],
  },
});
