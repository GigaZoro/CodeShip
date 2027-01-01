import { definePlugin } from "@oxlint/plugins";

import maxSettingsDescriptionLength from "./rules/max-settings-description-length.ts";
import namespaceNodeImports from "./rules/namespace-node-imports.ts";
import noDomTestEnvironment from "./rules/no-dom-test-environment.ts";
import noEmDashCopy from "./rules/no-em-dash-copy.ts";
import noFrameWaitsInBrowserTests from "./rules/no-frame-waits-in-browser-tests.ts";
import noGlobalProcessRuntime from "./rules/no-global-process-runtime.ts";
import noHermesUnsupportedApis from "./rules/no-hermes-unsupported-apis.ts";
import noHooklessUseFunction from "./rules/no-hookless-use-function.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noLowValueComments from "./rules/no-low-value-comments.ts";
import noManualMemo from "./rules/no-manual-memo.ts";
import noManualEffectRuntimeInTests from "./rules/no-manual-effect-runtime-in-tests.ts";
import noMobileUniwindThemeEscapeHatches from "./rules/no-mobile-uniwind-theme-escape-hatches.ts";
import noAmbiguousDetailNavigation from "./rules/no-ambiguous-detail-navigation.ts";
import noCanonicalKeyComparison from "./rules/no-canonical-key-comparison.ts";
import noMobilePullRequestGlyphLiterals from "./rules/no-mobile-pull-request-glyph-literals.ts";
import noNativeTitleTooltip from "./rules/no-native-title-tooltip.ts";
import noSparklesIcon from "./rules/no-sparkles-icon.ts";
import noStateBeforeCleanup from "./rules/no-state-before-cleanup.ts";
import noStoredThreadTitle from "./rules/no-stored-thread-title.ts";
import noUnboundedKill from "./rules/no-unbounded-kill.ts";
import noUnreasonedStateSync from "./rules/no-unreasoned-state-sync.ts";
import noUntranslatedText from "./rules/no-untranslated-text.ts";
import requireFormattingLocale from "./rules/require-formatting-locale.ts";
import noUntranslatedCopy from "./rules/no-untranslated-copy.ts";
import requireRegisteredListScroll from "./rules/require-registered-list-scroll.ts";
import noOutsetStateIndicators from "./rules/no-outset-state-indicators.ts";
import noPlatformEarlyReturnInTests from "./rules/no-platform-early-return-in-tests.ts";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.ts";
import noLayoutCommandApprovalWrites from "./rules/no-layout-command-approval-writes.ts";
import noControlOnlyShortcut from "./rules/no-control-only-shortcut.ts";
import noRawDisabledState from "./rules/no-raw-disabled-state.ts";
import noRawMcpRegistration from "./rules/no-raw-mcp-registration.ts";
import noRawProcessGroupSignal from "./rules/no-raw-process-group-signal.ts";
import noRawPowerShellScriptWrite from "./rules/no-raw-powershell-script-write.ts";
import noRawProcessProbe from "./rules/no-raw-process-probe.ts";
import noRawTaskkill from "./rules/no-raw-taskkill.ts";
import noRetiredEventTable from "./rules/no-retired-event-table.ts";
import noRemoteGitThroughExecute from "./rules/no-remote-git-through-execute.ts";
import noRawResizeObserver from "./rules/no-raw-resize-observer.ts";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.ts";
import noDuplicateTestTitle from "./rules/no-duplicate-test-title.ts";
import noSyncDiskIoInServer from "./rules/no-sync-disk-io-in-server.ts";
import noTestInLoop from "./rules/no-test-in-loop.ts";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import noRpcPermissionBypass from "./rules/no-rpc-permission-bypass.ts";
import noUnwaitedElementInFakeEnvironmentTests from "./rules/no-unwaited-element-in-fake-environment-tests.ts";
import noUnscopedHas from "./rules/no-unscoped-has.ts";
import noWallClockDuration from "./rules/no-wall-clock-duration.ts";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.ts";
import noWildcardListenInTests from "./rules/no-wildcard-listen-in-tests.ts";
import noWow64BinaryPath from "./rules/no-wow64-binary-path.ts";
import noNodeModulesJunction from "./rules/no-node-modules-junction.ts";
import noNodeFlagsForExecPath from "./rules/no-node-flags-for-exec-path.ts";
import noCheckoutTempDirInTests from "./rules/no-checkout-temp-dir-in-tests.ts";
import noDynamicCmd from "./rules/no-dynamic-cmd.ts";
import noWorkerThreads from "./rules/no-worker-threads.ts";
import preferCatchTags from "./rules/prefer-catch-tags.ts";
import preferEffectFn from "./rules/prefer-effect-fn.ts";
import requireCenteredScrollGutter from "./rules/require-centered-scroll-gutter.ts";
import requireDisposableRender from "./rules/require-disposable-render.ts";
import requireForceKillUnderDeadline from "./rules/require-force-kill-under-deadline.ts";
import requireJsonWrappedSubquery from "./rules/require-json-wrapped-subquery.ts";
import requireLiftedProcessLimitsInLiveTests from "./rules/require-lifted-process-limits-in-live-tests.ts";
import requireSettledEditorFocus from "./rules/require-settled-editor-focus.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";
import noProviderDriverBranching from "./rules/no-provider-driver-branching.ts";
import requireTestInputForListedFolders from "./rules/require-test-input-for-listed-folders.ts";
import requireToastSource from "./rules/require-toast-source.ts";

export default definePlugin({
  meta: {
    name: "t3code",
  },
  rules: {
    "max-settings-description-length": maxSettingsDescriptionLength,
    "namespace-node-imports": namespaceNodeImports,
    "no-dom-test-environment": noDomTestEnvironment,
    "no-em-dash-copy": noEmDashCopy,
    "no-frame-waits-in-browser-tests": noFrameWaitsInBrowserTests,
    "no-global-process-runtime": noGlobalProcessRuntime,
    "no-hermes-unsupported-apis": noHermesUnsupportedApis,
    "no-hookless-use-function": noHooklessUseFunction,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-low-value-comments": noLowValueComments,
    "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
    "no-manual-memo": noManualMemo,
    "no-mobile-uniwind-theme-escape-hatches": noMobileUniwindThemeEscapeHatches,
    "no-ambiguous-detail-navigation": noAmbiguousDetailNavigation,
    "no-canonical-key-comparison": noCanonicalKeyComparison,
    "no-mobile-pull-request-glyph-literals": noMobilePullRequestGlyphLiterals,
    "no-native-title-tooltip": noNativeTitleTooltip,
    "no-sparkles-icon": noSparklesIcon,
    "no-state-before-cleanup": noStateBeforeCleanup,
    "no-stored-thread-title": noStoredThreadTitle,
    "no-unbounded-kill": noUnboundedKill,
    "no-unreasoned-state-sync": noUnreasonedStateSync,
    "no-untranslated-text": noUntranslatedText,
    "require-formatting-locale": requireFormattingLocale,
    "no-untranslated-copy": noUntranslatedCopy,
    "require-registered-list-scroll": requireRegisteredListScroll,
    "no-outset-state-indicators": noOutsetStateIndicators,
    "no-platform-early-return-in-tests": noPlatformEarlyReturnInTests,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-layout-command-approval-writes": noLayoutCommandApprovalWrites,
    "no-control-only-shortcut": noControlOnlyShortcut,
    "no-raw-disabled-state": noRawDisabledState,
    "no-raw-mcp-registration": noRawMcpRegistration,
    "no-raw-process-group-signal": noRawProcessGroupSignal,
    "no-raw-powershell-script-write": noRawPowerShellScriptWrite,
    "no-raw-process-probe": noRawProcessProbe,
    "no-raw-taskkill": noRawTaskkill,
    "no-retired-event-table": noRetiredEventTable,
    "no-remote-git-through-execute": noRemoteGitThroughExecute,
    "no-raw-resize-observer": noRawResizeObserver,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-duplicate-test-title": noDuplicateTestTitle,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-rpc-permission-bypass": noRpcPermissionBypass,
    "no-unwaited-element-in-fake-environment-tests": noUnwaitedElementInFakeEnvironmentTests,
    "no-unscoped-has": noUnscopedHas,
    "no-sync-disk-io-in-server": noSyncDiskIoInServer,
    "no-wall-clock-duration": noWallClockDuration,
    "no-wall-clock-in-tests": noWallClockInTests,
    "no-wildcard-listen-in-tests": noWildcardListenInTests,
    "no-wow64-binary-path": noWow64BinaryPath,
    "no-node-modules-junction": noNodeModulesJunction,
    "no-node-flags-for-exec-path": noNodeFlagsForExecPath,
    "no-checkout-temp-dir-in-tests": noCheckoutTempDirInTests,
    "no-dynamic-cmd": noDynamicCmd,
    "no-worker-threads": noWorkerThreads,
    "prefer-catch-tags": preferCatchTags,
    "prefer-effect-fn": preferEffectFn,
    "require-centered-scroll-gutter": requireCenteredScrollGutter,
    "require-disposable-render": requireDisposableRender,
    "require-force-kill-under-deadline": requireForceKillUnderDeadline,
    "require-json-wrapped-subquery": requireJsonWrappedSubquery,
    "require-lifted-process-limits-in-live-tests": requireLiftedProcessLimitsInLiveTests,
    "require-settled-editor-focus": requireSettledEditorFocus,
    "require-suppression-reason": requireSuppressionReason,
    "require-test-input-for-listed-folders": requireTestInputForListedFolders,
    "no-provider-driver-branching": noProviderDriverBranching,
    "require-toast-source": requireToastSource,
  },
});
