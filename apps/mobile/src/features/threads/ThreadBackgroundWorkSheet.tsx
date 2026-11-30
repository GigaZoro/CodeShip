import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  connectionShowsLastKnownState,
  machineAvailability,
  machineShowsLastKnownState,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pendingTaskSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  backgroundWorkKindLabel,
  presentPendingBackgroundWork,
  previewHeldBackgroundWork,
  type PendingBackgroundWorkItem,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  heldWorkItemState,
  heldWorkItemStateLabel,
  offlineWorkHeadline,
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
import { useWorkspaceEnvironment } from "../../state/workspace";
import { environmentThreadShells } from "../../state/threads";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { t } from "../../lib/i18n";
import { SubagentStopButton } from "./SubagentStopButton";
import { useThreadTurnSubagents } from "./ThreadAgentsSheet";
import { useThreadStall } from "./useThreadStall";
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
  // Older servers name the remote child on the subagent record only.
  const remoteOf = (item: PendingBackgroundWorkItem) =>
    itemRemote(item, pendingTaskSubagent(item, subagents));
  const heldItems = previewHeldBackgroundWork(thread?.pendingBackgroundTasks ?? [], Infinity).held;
  const heldRemotes = heldItems.map((item) => ({ remote: remoteOf(item) }));
  const headlineEnvironmentId = heldRemotes[0]?.remote?.environmentId ?? null;
  const headlineMachine = useWorkspaceEnvironment(headlineEnvironmentId);
  const title =
    offlineWorkHeadline(heldRemotes, (environmentId) =>
      environmentId === headlineEnvironmentId
        ? connectionShowsLastKnownState(headlineMachine)
        : false,
    ) ?? t("Background work");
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
            remote={remoteOf(item)}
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
              title={title}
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
      <AndroidSheetHeader title={title} onBack={() => navigation.goBack()} />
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

type BackgroundWorkRemote = NonNullable<PendingBackgroundWorkItem["remote"]>;

function itemRemote(
  item: PendingBackgroundWorkItem,
  subagent: OrchestrationV2Subagent | undefined,
): BackgroundWorkRemote | undefined {
  if (item.remote !== undefined) return item.remote;
  const remoteChild = subagent?.remoteChild;
  return remoteChild === undefined
    ? undefined
    : {
        environmentId: remoteChild.environmentId,
        threadId: remoteChild.threadId,
        label: remoteChild.label,
      };
}

/** The row's subtitle: its kind and what the child needs; a streaming child re-renders only this. */
function BackgroundWorkSubtitle(props: {
  readonly item: PendingBackgroundWorkItem;
  readonly remote: BackgroundWorkRemote | undefined;
  readonly environmentId: EnvironmentId;
  readonly childThreadId: ThreadId | undefined;
}) {
  const { remote } = props;
  const childRef =
    remote !== undefined
      ? scopeThreadRef(remote.environmentId, remote.threadId)
      : props.childThreadId !== undefined
        ? scopeThreadRef(props.environmentId, props.childThreadId)
        : null;
  const child = useThreadShell(childRef);
  const remoteMachine = useWorkspaceEnvironment(remote?.environmentId ?? null);
  const parentMachine = useWorkspaceEnvironment(remote === undefined ? props.environmentId : null);
  // A local child read from an unreachable machine is last-known, so its quiet is not a stall.
  const parentUnreachable =
    parentMachine !== null &&
    machineShowsLastKnownState(machineAvailability(parentMachine.connectionState));
  const stalled = useThreadStall(parentUnreachable ? null : child) !== null;
  const state = heldWorkItemState({
    remoteOffline: connectionShowsLastKnownState(remoteMachine),
    child,
    stalled,
  });
  return (
    <Text className="text-xs text-foreground-muted">
      {backgroundWorkKindLabel(props.item.kind)}
      {state === null ? "" : ` · ${heldWorkItemStateLabel(state, remote?.label)}`}
    </Text>
  );
}

function BackgroundWorkRow(props: {
  readonly item: PendingBackgroundWorkItem;
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | undefined;
  readonly remote: BackgroundWorkRemote | undefined;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { item } = props;
  const childThreadId = item.childThreadId ?? props.subagent?.childThreadId ?? undefined;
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
        <BackgroundWorkSubtitle
          item={item}
          remote={props.remote}
          environmentId={props.environmentId}
          childThreadId={childThreadId}
        />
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
