import type { NativeStackHeaderItemMenu } from "@react-navigation/native-stack";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useThreadPreferenceMenu } from "./useThreadPreferenceMenu";
import { useWorkspaceSidebarHeaderItem } from "../layout/useWorkspaceSidebarHeaderItem";
import { StackActions, useNavigation } from "@react-navigation/native";
import { threadHeaderAppearance } from "./thread-header-appearance";
import { isDuoDevice } from "../../lib/device-type";
import type { AppNativeStackNavigationOptions } from "../../native/StackHeader";
import { useDeviceType } from "../../native/native-layout-metrics";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import {
  type ThreadGitControlsProps,
  useThreadGitCenterHeaderItems,
  useThreadGitRightHeaderItems,
} from "./ThreadGitControls";
import type { ThreadPinAction } from "./useThreadPinAction";
import { t } from "../../lib/i18n";

type NativeHeaderItems = ReadonlyArray<Record<string, unknown>>;

export function useThreadHeaderOptions(props: {
  readonly title: string;
  readonly thread?: EnvironmentThreadShell;
  readonly subtitle: string;
  readonly headerColor: string;
  readonly usesNativeHeaderGlass: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly onOpenStarred?: () => void;
  /** Opens the chat this one was launched or forked from. */
  readonly onOpenParent?: () => void;
  readonly draft?: boolean;
  readonly pin?: ThreadPinAction | null;
}) {
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const deviceType = useDeviceType();
  const usesDuoHeader = usesNativeWorkspaceColumns && isDuoDevice(deviceType);
  const navigation = useNavigation();
  const { layout, startNewTask } = useAdaptiveWorkspaceLayout();
  const sidebarHeaderItem = useWorkspaceSidebarHeaderItem();
  const pinHeaderItems: NativeHeaderItems = props.pin
    ? [
        withNativeGlassHeaderItem({
          accessibilityLabel: props.pin.pinned ? t("Unpin thread") : t("Pin thread"),
          icon: { name: props.pin.pinned ? "pin.slash" : "pin", type: "sfSymbol" as const },
          identifier: "thread-right-pin",
          onPress: props.pin.onToggle,
          type: "button" as const,
        }),
      ]
    : [];
  const threadCenterHeaderItems = [
    ...useThreadGitCenterHeaderItems(props.gitControls),
    ...pinHeaderItems,
  ];
  const compactRightHeaderItems = [
    ...useThreadGitRightHeaderItems(props.gitControls),
    ...pinHeaderItems,
  ];
  const splitLeftHeaderItems: NativeHeaderItems = [
    ...(!usesDuoHeader
      ? [
          {
            spacing: 18,
            type: "spacing" as const,
          },
        ]
      : []),
    ...(props.onReturnToThread
      ? [
          withNativeGlassHeaderItem({
            accessibilityLabel: t("Return to chat"),
            icon: { name: "chevron.left", type: "sfSymbol" as const },
            identifier: "thread-left-return",
            onPress: props.onReturnToThread,
            type: "button" as const,
          }),
        ]
      : []),
    sidebarHeaderItem,
    ...(!usesDuoHeader && !props.draft
      ? [
          withNativeGlassHeaderItem({
            accessibilityLabel: t("New task"),
            icon: { name: "square.and.pencil", type: "sfSymbol" as const },
            identifier: "thread-left-new-task",
            label: t("New task"),
            onPress: startNewTask,
            type: "button" as const,
          }),
        ]
      : []),
  ];
  const canGoBack = navigation.canGoBack();
  const compactHomeHeaderItems: NativeHeaderItems = [
    withNativeGlassHeaderItem({
      accessibilityLabel: t("Go to threads list"),
      icon: { name: "list.bullet", type: "sfSymbol" as const },
      identifier: "thread-left-home",
      onPress: () => navigation.dispatch(StackActions.replace("Home")),
      type: "button" as const,
    }),
  ];

  const preferences = useThreadPreferenceMenu(props.thread);
  const preferenceMenu =
    preferences.items.length > 0
      ? withNativeGlassHeaderItem({
          type: "menu",
          identifier: "thread-right-preferences",
          accessibilityLabel: t("Thread preferences"),
          label: t("Thread preferences"),
          icon: { name: "ellipsis.circle", type: "sfSymbol" },
          menu: {
            title: t("Thread preferences"),
            items: preferences.items.map((item) => ({
              type: "submenu",
              label: item.label,
              items: item.children.map((child) => ({
                type: "action",
                label: child.label,
                state: child.checked ? "on" : "off",
                onPress: () => {
                  preferences.select(child.id);
                },
              })),
            })),
          },
        } satisfies NativeStackHeaderItemMenu)
      : null;
  const rightHeaderItems =
    usesDuoHeader || layout.usesSplitView ? threadCenterHeaderItems : compactRightHeaderItems;

  const starredHeaderItems = props.onOpenStarred
    ? [
        withNativeGlassHeaderItem({
          accessibilityLabel: t("Starred messages"),
          icon: { name: "star.fill", type: "sfSymbol" as const },
          identifier: "thread-starred-messages",
          onPress: props.onOpenStarred,
          type: "button" as const,
        }),
      ]
    : [];
  const parentHeaderItems = props.onOpenParent
    ? [
        withNativeGlassHeaderItem({
          accessibilityLabel: t("Go to parent chat"),
          icon: { name: "arrow.turn.left.up", type: "sfSymbol" as const },
          identifier: "thread-go-to-parent",
          onPress: props.onOpenParent,
          type: "button" as const,
        }),
      ]
    : [];
  const options: AppNativeStackNavigationOptions = {
    ...threadHeaderAppearance(props.usesNativeHeaderGlass),
    headerTitle: props.title,
    title: props.title,
    headerBackVisible: !layout.usesSplitView,
    unstable_headerLeftItems: layout.usesSplitView
      ? () => splitLeftHeaderItems
      : canGoBack
        ? undefined
        : () => compactHomeHeaderItems,
    // The workspace navigator adds compose to the Duo detail column's bar.
    unstable_headerRightItems: () => [
      ...parentHeaderItems,
      ...starredHeaderItems,
      ...rightHeaderItems,
      ...(preferenceMenu ? [preferenceMenu] : []),
    ],
    unstable_headerToolbarItems: () => [],
    unstable_headerSubtitle: props.usesNativeHeaderGlass ? props.subtitle : undefined,
    contentStyle: undefined,
  };
  const { environmentId, threadId, gitStatus } = props.gitControls;
  return {
    options,
    // Factories re-read only on version changes; include displayed items and hidden callback state such as default refs.
    optionsVersion: [
      splitLeftHeaderItems,
      threadCenterHeaderItems,
      compactRightHeaderItems,
      preferenceMenu,
      starredHeaderItems,
      parentHeaderItems,
      usesDuoHeader,
      environmentId,
      threadId,
      gitStatus?.isDefaultRef,
      gitStatus?.refName,
      gitStatus?.pr?.url,
    ],
    sidebar: false,
    preferences,
  };
}
