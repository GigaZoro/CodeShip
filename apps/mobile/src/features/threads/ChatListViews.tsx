import { useAtomValue } from "@effect/atom-react";
import {
  isListedThreadLineage,
  threadFolderKey,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { workstreamIssueTargets } from "@t3tools/client-runtime/chat-workstreams";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { MenuAction } from "@react-native-menu/menu";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { t } from "../../lib/i18n";
import { useThreadFolderNames } from "../../state/thread-folders";
import { environmentServerConfigsAtom } from "../../state/server";
import { issueEnvironment } from "../../state/issues";
import { useManualSteps } from "../../state/manualSteps";
import { threadFolderTargetsAtom, useThreadFolderActions } from "./useThreadFolderActions";

const noTargets = workstreamIssueTargets([]);

export function useChatListViews(input: {
  threads: readonly EnvironmentThreadShell[];
  environmentId: EnvironmentId | null;
  projectRefs: readonly { environmentId: EnvironmentId; projectId: ProjectId }[] | null;
  workstreams: boolean;
  searching: boolean;
  now: string;
  hiddenTaskThreadKeys: ReadonlySet<string>;
}) {
  const names = useThreadFolderNames();
  const [filter, setFilter] = useState<string>();
  const selected = names.find((name) => threadFolderKey(name) === filter);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { state } = useManualSteps();
  const unlandedRuns = new Map<string, string>();
  for (const row of state?.repairs ?? []) {
    if (row.reason === "unlanded")
      unlandedRuns.set(`${row.environmentId}:${row.threadId}`, row.runId);
  }
  const enabled = input.workstreams && !input.searching;
  const targets = enabled
    ? workstreamIssueTargets(
        input.threads.filter(
          (thread) =>
            thread.archivedAt === null &&
            isListedThreadLineage(thread.lineage) &&
            !input.hiddenTaskThreadKeys.has(thread.environmentId + ":" + thread.id) &&
            !effectiveSnoozed(thread, { now: input.now }) &&
            thread.pinnedAt == null &&
            thread.folder == null &&
            thread.settledOverride !== "settled" &&
            configs.get(thread.environmentId)?.environment.capabilities.issues === true &&
            (input.environmentId === null || input.environmentId === thread.environmentId) &&
            (input.projectRefs === null ||
              input.projectRefs.some(
                (ref) =>
                  ref.environmentId === thread.environmentId && ref.projectId === thread.projectId,
              )),
        ),
      )
    : noTargets;
  const labels = useAtomValue(issueEnvironment.workstreamLabels(targets));
  return {
    names,
    selected,
    setFilter,
    layout: {
      settledFolder: selected === undefined ? undefined : filter,
      workstreamLabels: enabled ? labels : undefined,
      unlandedRuns,
    },
  };
}

/** The menu remains available even when the last chat in a saved folder settles. */
export function ChatListViews(props: {
  view: ReturnType<typeof useChatListViews>;
  workstreams: boolean;
  toggleWorkstreams: () => void;
  openSettled: () => void;
}) {
  const { names, selected, setFilter } = props.view;
  const { promptRenameFolder, confirmDeleteFolder } = useThreadFolderActions();
  const canEdit = useAtomValue(threadFolderTargetsAtom).length > 0;
  const choices = (action: string): MenuAction[] =>
    names.map((name) => ({
      id: action + ":" + threadFolderKey(name),
      title: name,
      ...(action === "filter"
        ? { state: selected === name ? ("on" as const) : ("off" as const) }
        : {}),
    }));
  const actions: MenuAction[] = [
    {
      id: "streams",
      title: t("Group by workstream"),
      state: props.workstreams ? "on" : "off",
    },
    ...(names.length === 0
      ? []
      : [
          {
            id: "history",
            title: t("Filter settled chats by folder"),
            subactions: [
              {
                id: "all",
                title: t("All folders"),
                state: selected === undefined ? ("on" as const) : ("off" as const),
              },
              ...choices("filter"),
            ],
          },
          {
            id: "rename",
            title: t("Rename folder…"),
            attributes: { disabled: !canEdit },
            subactions: choices("rename"),
          },
          {
            id: "delete",
            title: t("Delete folder…"),
            attributes: { disabled: !canEdit, destructive: true },
            subactions: choices("delete"),
          },
        ]),
  ];
  const label = [
    t("Chat folders"),
    props.workstreams ? t("Group by workstream") : null,
    selected ? t("Settled in {folder}", { folder: selected }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View className="items-start px-3">
      <Menu
        title={t("Chat folders")}
        actions={actions}
        onPressAction={({ nativeEvent: { event } }) => {
          if (event === "streams") return props.toggleWorkstreams();
          if (event === "all") {
            setFilter(undefined);
            props.openSettled();
            return;
          }
          const separator = event.indexOf(":");
          if (separator < 0) return;
          const key = event.slice(separator + 1);
          const name = names.find((n) => threadFolderKey(n) === key);
          if (!name) return;
          switch (event.slice(0, separator)) {
            case "filter":
              setFilter(key);
              props.openSettled();
              break;
            case "rename":
              promptRenameFolder(name);
              break;
            case "delete":
              confirmDeleteFolder(name);
              break;
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          className="min-h-11 flex-row items-center gap-2 px-2 active:opacity-70"
        >
          <Text className="shrink text-sm font-t3-medium text-foreground-muted">{label}</Text>
          <Text className="text-sm text-foreground-muted">⌄</Text>
        </Pressable>
      </Menu>
    </View>
  );
}
