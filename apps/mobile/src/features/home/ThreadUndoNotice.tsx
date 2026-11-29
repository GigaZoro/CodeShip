import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Toast } from "../../components/ui/Toast";
import {
  useDeviceType,
  useDuoBottomBarInset,
  useNativeLayoutMetrics,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { workspaceSearchBottomClearance } from "../layout/workspace/workspace-tabs-state";
import { androidHomeFabPosition } from "./AndroidHomeFab.shared";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  useThreadUndoNotice,
} from "./thread-undo-notice";
import { t, tn } from "../../lib/i18n";

export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  /** Android's New thread button sits at the bottom edge; the notice rises above it. */
  readonly aboveHomeFab?: boolean;
}) {
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { fabSize } = useAndroidControlSizing();
  const notice = useThreadUndoNotice();
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const rootMetrics = useNativeLayoutMetrics();
  const workspace = useWorkspaceTabs();
  const deviceType = useDeviceType();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const horizontalInsets =
    Platform.OS === "ios"
      ? deviceType === "phone"
        ? { left: 29, right: 23 }
        : { left: 20, right: 20 }
      : { left: 12, right: 12 };
  // The Duo's native tab pill extends above the 48-point toolbar reservation.
  const workspacePadding =
    useDuoBottomBarInset() === undefined
      ? deviceType === "phone" && keyboardHeight === 0
        ? 32
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  if (instance.notice !== notice) setInstance({ notice, key: instance.key + 1 });
  if (!props.visible || notice === null) return null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    workspace?.state.tabs.threads.searchMode === "resting";
  const bottom =
    Platform.OS === "ios"
      ? foldedResting
        ? // Sit level with the rail's tab pill, which floats inside the bottom safe area.
          Math.max(
            rootMetrics.bottomBarInset ?? rootMetrics.safeArea.bottom + 8,
            keyboardHeight + 8,
          )
        : rootMetrics?.hasHinge && rootMetrics.verticalBarEdge !== "none"
          ? // The column's safe area already includes UIKit's search toolbar in this posture.
            workspaceSearchBottomClearance({
              bottomInset: rootMetrics.safeArea.bottom,
              bottomBarInset: rootMetrics.bottomBarInset,
              keyboardHeight,
            }) -
            16 +
            8
          : Math.max(
              insets.bottom,
              columnMetrics?.safeArea.bottom ?? 0,
              (workspace?.bottomClearance ?? 0) - workspacePadding,
            ) + 8
      : floatingTabsEnabled && keyboardHeight === 0
        ? Math.max(insets.bottom + 12, workspace?.bottomClearance ?? 0)
        : props.aboveHomeFab && !floatingTabsEnabled
          ? androidHomeFabPosition(insets.bottom, false).bottom + fabSize + 12
          : insets.bottom + 12;
  return (
    <View
      key={instance.key}
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
    >
      <Toast
        message={
          notice.title ??
          (notice.action === "Settled"
            ? notice.count !== undefined
              ? tn(notice.count, "Settled {count} thread", "Settled {count} threads")
              : t("Settled thread")
            : notice.action === "Snoozed"
              ? t("Snoozed thread")
              : t("Unpinned thread"))
        }
        action={{
          label: t("Undo"),
          onPress: () => {
            void notice.undo();
          },
        }}
        dismissMode="swipe"
        onDismiss={() => {
          // A newer action can replace the notice while the swipe is animating out.
          if (readThreadUndoNotice() === notice) dismissThreadUndoNotice();
        }}
      />
    </View>
  );
}
