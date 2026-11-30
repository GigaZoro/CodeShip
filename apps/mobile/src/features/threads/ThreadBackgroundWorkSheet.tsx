import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  machineAvailability,
  machineShowsLastKnownState,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pendingTaskSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  backgroundWorkKindLabel,
  presentPendingBackgroundWork,
  type PendingBackgroundWorkItem,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  heldWorkItemState,
  heldWorkItemStateLabel,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as Haptics from "expo-haptics";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { ScreenStack } from "react-native-screens";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AndroidSheetHeader } from "../../components/ui/AndroidScreenHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeStackScreenOptions, nativeHeaderScrollEdgeEffects } from "../../native/StackHeader";
import { NativeHeader, NativeScreen } from "../../native/ThemedScreenStack";
import { useThreadShell } from "../../state/entities";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { environmentThreadShells } from "../../state/threads";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { t } from "../../lib/i18n";
import { SubagentStopButton } from "./SubagentStopButton";
import { useThreadTurnSubagents } from "./ThreadAgentsSheet";
import { useVisibleSecondClock } from "./use-visible-second-clock";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const target = route.params;
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(target.environmentId, target.threadId)),
  );
  const presentation = presentPendingBackgroundWork(thread?.pendingBackgroundTasks ?? []);
  const subagents = useThreadTurnSubagents(target)?.subagents ?? [];
  const workspaceEnvironments = useWorkspaceEnvironments();
  const isEnvironmentOffline = (environmentId: EnvironmentId) => {
    const environment = workspaceEnvironments.find(
      (candidate) => candidate.environmentId === environmentId,
    );
    return (
      environment !== undefined &&
      machineShowsLastKnownState(machineAvailability(environment.connectionState))
    );
  };
  const openThread = (threadId: ThreadId) => {
    void Haptics.selectionAsync();
    // A thread replaces the leaf sheet so workspace back navigation still works.
    navigation.dispatch(
      StackActions.replace("Thread", { environmentId: target.environmentId, threadId }),
    );
  };
  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {presentation === null ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          {t("Nothing running in the background.")}
        </Text>
      ) : (
        presentation.items.map((item) => (
          <BackgroundWorkRow
            key={item.taskId}
            item={item}
            environmentId={target.environmentId}
            subagent={pendingTaskSubagent(item, subagents)}
            isEnvironmentOffline={isEnvironmentOffline}
            onOpen={openThread}
          />
        ))
      )}
    </ScrollView>
  );
  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <ScreenStack style={{ flex: 1 }}>
          <NativeScreen
            activityState={2}
            enabled
            isNativeStack
            screenId="thread-background-work-sheet-native"
            scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
            className="flex-1 bg-sheet"
          >
            {content}
            <NativeHeader
              backgroundColor="rgba(0,0,0,0)"
              tintColorClassName="accent-foreground"
              hideBackButton
              hideShadow={false}
              title={t("Background work")}
              titleColorClassName="accent-foreground"
              titleFontSize={18}
              titleFontWeight="800"
              translucent
            />
          </NativeScreen>
        </ScreenStack>
      </View>
    );
  }
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AndroidSheetHeader title={t("Background work")} onBack={() => navigation.goBack()} />
      <ScreenContent insetHorizontal={layout.usesSplitView}>{content}</ScreenContent>
    </View>
  );
}

function BackgroundWorkElapsed(props: { readonly startedAtMs: number }) {
  const nowMs = useVisibleSecondClock(true);
  return (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
      {formatDuration(Math.max(1_000, nowMs - props.startedAtMs))}
    </Text>
  );
}

function BackgroundWorkRow(props: {
  readonly item: PendingBackgroundWorkItem;
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | undefined;
  readonly isEnvironmentOffline: (environmentId: EnvironmentId) => boolean;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { item } = props;
  const childThreadId = item.childThreadId ?? props.subagent?.childThreadId ?? undefined;
  const nowMs = useVisibleSecondClock(true);
  const childShell = useThreadShell(
    item.remote !== undefined
      ? scopeThreadRef(item.remote.environmentId, item.remote.threadId)
      : childThreadId !== undefined
        ? scopeThreadRef(props.environmentId, childThreadId)
        : null,
  );
  const state = heldWorkItemState({
    remoteOffline:
      item.remote !== undefined && props.isEnvironmentOffline(item.remote.environmentId),
    child: childShell,
    now: nowMs,
  });
  const summary = (
    <View className="min-w-0 flex-1 flex-row items-center gap-3 py-3.5">
      <SymbolView
        name={
          item.kind === "subagent" ? "person.2" : item.kind === "monitor" ? "clock" : "terminal"
        }
        size={15}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <View className="min-w-0 flex-1">
        <Text className="font-t3-medium text-sm text-foreground">{item.label}</Text>
        <Text className="text-xs text-foreground-muted">
          {backgroundWorkKindLabel(item.kind)}
          {state === null ? "" : ` · ${heldWorkItemStateLabel(state, item.remote?.label)}`}
        </Text>
      </View>
      {item.startedAtMs === null ? null : <BackgroundWorkElapsed startedAtMs={item.startedAtMs} />}
      {childThreadId === undefined ? null : (
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
      )}
    </View>
  );
  return (
    <View className="flex-row items-center gap-2 border-b border-border">
      {childThreadId === undefined ? (
        <View accessible className="min-w-0 flex-1">
          {summary}
        </View>
      ) : (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={t("Open subagent {label}", { label: item.label })}
          onPress={() => props.onOpen(childThreadId)}
          className="min-w-0 flex-1 active:opacity-70"
        >
          {summary}
        </Pressable>
      )}
      {props.subagent === undefined ? null : (
        <SubagentStopButton environmentId={props.environmentId} subagent={props.subagent} />
      )}
    </View>
  );
}
