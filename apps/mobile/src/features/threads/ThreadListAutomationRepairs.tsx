import { useAtomValue } from "@effect/atom-react";
import type { ManualStepsState } from "@t3tools/client-runtime/state/manualSteps";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { collectAutomationRepairs } from "@t3tools/client-runtime/state/thread-inbox";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { t, tn } from "../../lib/i18n";
import { environmentThreadShells } from "../../state/threads";

export function ThreadListAutomationRepairs(props: {
  observations: ManualStepsState["repairs"];
  nowMs: number;
  onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const groups = collectAutomationRepairs(threads, props.observations ?? [], props.nowMs);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (!groups.length) return null;
  const count = groups.reduce((total, group) => total + group.threads.length, 0);
  const label = t("Automation could not fix these problems");
  return (
    <View className="px-4">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        className="min-h-11 flex-row items-center gap-2 active:opacity-70"
        onPress={() => setExpanded(!expanded)}
      >
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={14}
          tintColorClassName="accent-chevron"
        />
        <Text className="flex-1 text-sm font-t3-medium text-foreground">{label}</Text>
        <Text className="text-sm text-foreground-muted">{count}</Text>
      </Pressable>
      {expanded
        ? groups.map((group) => {
            const cause =
              group.reason === "unlanded"
                ? t("Unmerged changes")
                : group.reason === "stalled"
                  ? t("Run stalled")
                  : (group.detail ?? t("Run failed"));
            const show = open === group.key;
            return (
              <View key={group.key}>
                <Pressable
                  className="min-h-11 flex-row items-center gap-2 pl-3 active:opacity-70"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: show }}
                  onPress={() => setOpen(show ? null : group.key)}
                >
                  <SymbolView
                    name={show ? "chevron.down" : "chevron.right"}
                    size={12}
                    tintColorClassName="accent-chevron"
                  />
                  <Text
                    className="flex-1 text-sm text-foreground-muted"
                    numberOfLines={show ? undefined : 2}
                  >
                    {cause} · {tn(group.threads.length, "{count} chat", "{count} chats")}
                  </Text>
                </Pressable>
                {show
                  ? group.threads.map((thread) => (
                      <Pressable
                        accessibilityRole="button"
                        className="min-h-11 justify-center pl-7 active:opacity-70"
                        key={thread.environmentId + ":" + thread.id}
                        onPress={() => props.onSelectThread(thread)}
                      >
                        <Text className="text-sm text-foreground">{thread.title}</Text>
                      </Pressable>
                    ))
                  : null}
              </View>
            );
          })
        : null}
    </View>
  );
}
