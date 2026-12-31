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
  presentUndeliveredResults,
  previewHeldBackgroundWork,
  type PendingBackgroundWorkItem,
  type UndeliveredResultPresentationItem,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  heldWorkItemState,
  heldWorkItemStateLabel,
  offlineWorkHeadline,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as Haptics from "expo-haptics";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useThreadShell } from "../../state/entities";
import { useWorkspaceEnvironment } from "../../state/workspace";
import { environmentThreadShells } from "../../state/threads";
import { t } from "../../lib/i18n";
import { SubagentStopButton } from "./SubagentStopButton";
import { useThreadTurnSubagents } from "./ThreadAgentsSheet";
import { useThreadStall } from "./useThreadStall";
import { useVisibleSecondClock } from "./use-visible-second-clock";

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const target = route.params;
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(target.environmentId, target.threadId)),
  );
  const presentation = presentPendingBackgroundWork(thread?.pendingBackgroundTasks ?? [], t);
  const undelivered = presentUndeliveredResults(thread?.undeliveredResults, t);
  const subagents = useThreadTurnSubagents(target)?.subagents ?? [];
  const heldItems = previewHeldBackgroundWork(thread?.pendingBackgroundTasks ?? [], Infinity).held;
  const firstRemoteId = heldItems[0]?.remote?.environmentId;
  const headlineEnvironmentId =
    firstRemoteId !== undefined &&
    heldItems.every((item) => item.remote?.environmentId === firstRemoteId)
      ? firstRemoteId
      : null;
  const headlineMachine = useWorkspaceEnvironment(headlineEnvironmentId);
  const title =
    offlineWorkHeadline(heldItems, (environmentId) =>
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
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {presentation === null && undelivered === null ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          {t("Nothing running in the background.")}
        </Text>
      ) : (
        <>
          {presentation?.items.map((item) => (
            <BackgroundWorkRow
              key={item.taskId}
              item={item}
              environmentId={target.environmentId}
              subagent={pendingTaskSubagent(item, subagents)}
              remote={item.remote}
              onOpen={openThread}
            />
          ))}
          {undelivered?.heldNote === undefined ? null : (
            <Text className="pt-3.5 text-sm text-foreground">{undelivered.heldNote}</Text>
          )}
          {undelivered?.items.map((item) => (
            <UndeliveredResultRow key={item.taskId} item={item} onOpen={openThread} />
          ))}
        </>
      )}
    </ScrollView>
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={title} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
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
  const shell = useThreadShell(childRef);
  const remoteMachine = useWorkspaceEnvironment(remote?.environmentId ?? null);
  const parentMachine = useWorkspaceEnvironment(
    remote === undefined && childRef !== null ? props.environmentId : null,
  );
  // A shell read from an unreachable or switched-off machine is last-known: its quiet is no
  // stall and its approvals or failure may be gone.
  const childMachine = remote === undefined ? parentMachine : remoteMachine;
  const frozen =
    childMachine !== null &&
    machineShowsLastKnownState(machineAvailability(childMachine.connectionState));
  const child = frozen ? null : shell;
  const stalled = useThreadStall(child) !== null;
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

function UndeliveredResultRow(props: {
  readonly item: UndeliveredResultPresentationItem;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { item } = props;
  const childThreadId = item.childThreadId;
  const summary = (
    <View className="min-w-0 flex-1 flex-row items-center gap-3 py-3.5">
      <SymbolView
        name={item.kind === "subagent" ? "person.2" : "terminal"}
        size={15}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <View className="min-w-0 flex-1">
        <Text className="font-t3-medium text-sm text-foreground">{item.label}</Text>
        <Text className="text-xs text-foreground-muted">
          {`${backgroundWorkKindLabel(item.kind)} · ${t("Finished · waiting to continue")}`}
        </Text>
      </View>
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
    </View>
  );
}
