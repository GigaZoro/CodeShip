import { useMemo } from "react";
import { AppBar } from "../../components/ui/AppBar";
import { ScreenHeaderButton } from "../../components/ui/ScreenHeaderButton";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-content-stack";
import { useThreadHeaderOptions } from "./useThreadHeaderOptions";
import { useWorkspaceBackNavigation } from "../workspace/useAndroidWorkspaceNavigation";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import type { ThreadPinAction } from "./useThreadPinAction";
import { t } from "../../lib/i18n";

export function ThreadHeader(
  props: Parameters<typeof useThreadHeaderOptions>[0] & {
    readonly hasThreadCwd: boolean;
    readonly hasWorkspaceRoot: boolean;
    readonly fileInspectorSupported: boolean;
    readonly inspectorMode: ThreadInspectorMode | null;
    readonly onToggleInspector: () => void;
    readonly onOpenGitInspector: () => void;
    readonly onOpenFilesInspector: () => void;
    readonly pin?: ThreadPinAction | null;
  },
) {
  const goBack = useWorkspaceBackNavigation("threads");
  const { layout, panes, toggleAuxiliaryPane, composerKeyboardActive } =
    useAdaptiveWorkspaceLayout();
  const { onOpenTerminal, onMergeBack, mergingBack } = props.gitControls;
  const native = useThreadHeaderOptions(props);
  const preferences = native.preferences;
  const androidHeaderActions = useMemo<ReadonlyArray<AppBarAction>>(() => {
    const actions: AppBarAction[] = [];
    if (props.onOpenParent) {
      actions.push({
        accessibilityLabel: t("Go to parent chat"),
        icon: "arrow.turn.left.up",
        onPress: props.onOpenParent,
      });
    }
    if (props.onOpenStarred) {
      actions.push({
        accessibilityLabel: t("Starred messages"),
        icon: "star.fill",
        onPress: props.onOpenStarred,
      });
    }
    if (props.onReturnToThread) {
      actions.push({
        accessibilityLabel: t("Return to chat"),
        icon: "chevron.left",
        onPress: props.onReturnToThread,
      });
    }
    if (props.hasThreadCwd) {
      const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
      actions.push({
        accessibilityLabel: filesVisible ? t("Close files") : t("Open files"),
        selected: filesVisible,
        icon: "folder",
        onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
      });
    }
    if (props.pin) {
      actions.push({
        accessibilityLabel: props.pin.pinned ? t("Unpin thread") : t("Pin thread"),
        icon: props.pin.pinned ? "pin.slash" : "pin",
        onPress: props.pin.onToggle,
      });
    }
    if (props.hasWorkspaceRoot && props.gitControls.canOpenTerminal) {
      actions.push({
        accessibilityLabel: t("Open terminal"),
        icon: "terminal",
        onPress: () => onOpenTerminal(null),
      });
    }
    actions.push({
      accessibilityLabel: t("Open git controls"),
      icon: "point.topleft.down.curvedto.point.bottomright.up",
      onPress: props.onOpenGitInspector,
    });
    if (onMergeBack) {
      actions.push({
        accessibilityLabel: t("Merge back to source"),
        icon: PullRequestGlyph.merged,
        onPress: onMergeBack,
        disabled: mergingBack,
        loading: mergingBack,
      });
    }
    return actions;
  }, [
    props.inspectorMode,
    panes.auxiliaryPaneVisible,
    props.onOpenFilesInspector,
    onOpenTerminal,
    onMergeBack,
    mergingBack,
    props.onOpenGitInspector,
    toggleAuxiliaryPane,
    props.onReturnToThread,
    props.pin,
    props.onOpenStarred,
    props.onOpenParent,
    props.hasThreadCwd,
    props.hasWorkspaceRoot,
    props.gitControls.canOpenTerminal,
  ]);

  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      sidebar={native.sidebar}
      options={native.options}
      optionsVersion={native.optionsVersion}
      trailing={
        props.fileInspectorSupported && props.hasThreadCwd ? (
          <ScreenHeaderButton
            accessibilityLabel={
              props.inspectorMode !== null && panes.auxiliaryPaneVisible
                ? t("Hide inspector")
                : t("Show inspector")
            }
            icon="sidebar.right"
            selected={props.inspectorMode !== null && panes.auxiliaryPaneVisible}
            onPress={props.onToggleInspector}
          />
        ) : null
      }
      onBack={layout.usesSplitView ? undefined : goBack}
      actions={androidHeaderActions}
      menus={
        preferences.items.length === 0
          ? undefined
          : [
              {
                title: t("Thread preferences"),
                icon: "ellipsis.circle",
                items: preferences.items.map((item) => ({
                  id: item.id,
                  title: item.label,
                  items: item.children.map((child) => ({
                    id: child.id,
                    title: child.label,
                    selected: child.checked,
                    onPress: () => {
                      preferences.select(child.id);
                    },
                  })),
                })),
              },
            ]
      }
      hideBottomBorder
      compact={composerKeyboardActive}
    />
  );
}
