import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type RunId,
  hostPressureRanking,
  severeHostPressureKinds,
} from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { formatBytes } from "../../lib/formatBytes";
import { t, tn } from "../../lib/i18n";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { hostPressureAgentUsage } from "./hostPressureAgentUsage";

type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  readonly canForceStop: boolean;
};

/** Only severe pressure earns a warning: a machine that is merely busy is working as intended. */
export function HostPressureBanner() {
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = config.hostPressure;
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    return connected && pressure !== undefined && severeHostPressureKinds(pressure).length > 0
      ? [
          {
            environmentId,
            label: config.environment.label,
            pressure,
            canForceStop: config.environment.capabilities.threadForceStop === true,
          },
        ]
      : [];
  });
  if (strained.length === 0) return null;
  const only = strained.length === 1 ? strained[0]! : null;
  // One card however many machines are strained, so the thread list stays in view.
  return (
    <View className="px-4 pb-2">
      <View
        accessibilityRole="summary"
        className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-3"
      >
        {only === null ? (
          <MachinesDetails strained={strained} />
        ) : (
          <SingleMachineDetails entry={only} machineName={configs.size > 1 ? only.label : null} />
        )}
      </View>
    </View>
  );
}

function WarningTitle(props: { readonly title: string }) {
  return (
    <View className="flex-row items-center gap-2">
      <SymbolView
        name="exclamationmark.triangle"
        size={14}
        tintColorClassName="accent-warning-foreground"
      />
      <AppText textRole="footnote" className="min-w-0 flex-1 font-t3-medium text-foreground">
        {props.title}
      </AppText>
    </View>
  );
}

/** Overload covers both CPU and storage stalls, which share one title. */
const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);

function machinesTitle(strained: ReadonlyArray<Strained>): string {
  const count = strained.length;
  const groups = new Set(
    strained.map((entry) => titleGroup(severeHostPressureKinds(entry.pressure)[0]!)),
  );
  if (groups.size > 1)
    return tn(count, "{count} machine needs attention", "{count} machines need attention");
  switch ([...groups][0]!) {
    case "memory":
      return tn(
        count,
        "Memory is slowing agents on {count} machine",
        "Memory is slowing agents on {count} machines",
      );
    case "disk":
      return tn(
        count,
        "{count} machine is almost out of disk space",
        "{count} machines are almost out of disk space",
      );
    default:
      return tn(count, "{count} machine is overloaded", "{count} machines are overloaded");
  }
}

function kindTitle(kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null
        ? t("Memory is slowing agents down")
        : t("Memory is slowing agents on {name}", { name });
    case "disk":
      return name === null
        ? t("Almost out of disk space")
        : t("{name} is almost out of disk space", { name });
    case "cpu":
    case "io":
      return name === null ? t("Machine overloaded") : t("{name} is overloaded", { name });
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
function kindExplanation(kind: HostPressureKind, pressure: HostPressure | null): string {
  switch (kind) {
    case "memory":
      return t(
        "Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.",
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? t("Agents fail once the disk is full. Remove worktrees you no longer need.")
        : t(
            "{free} left where T3.CodeShip keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.",
            { free: formatBytes(pressure.diskFreeBytes) },
          );
    case "cpu":
      return t("Work waits for a free CPU most of the time, so agents and builds run slowly.");
    case "io":
      return t("Work waits on disk reads and writes most of the time, so agents run slowly.");
  }
}

function SingleMachineDetails(props: {
  readonly entry: Strained;
  readonly machineName: string | null;
}) {
  const { pressure } = props.entry;
  return (
    <>
      {severeHostPressureKinds(pressure).map((kind) => (
        <View key={kind} className="gap-1">
          <WarningTitle title={kindTitle(kind, props.machineName)} />
          <AppText textRole="caption" className="text-muted-foreground">
            {kindExplanation(kind, pressure)}
          </AppText>
        </View>
      ))}
      <AgentRows entry={props.entry} />
    </>
  );
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: { readonly strained: ReadonlyArray<Strained> }) {
  const kinds = (["memory", "disk", "cpu", "io"] as const).filter((kind) =>
    props.strained.some((entry) => entry.pressure[kind] === "severe"),
  );
  return (
    <>
      <WarningTitle title={machinesTitle(props.strained)} />
      {kinds.map((kind) => (
        <View key={kind} className="gap-1">
          {kinds.length > 1 ? (
            <AppText textRole="footnote" className="text-foreground">
              {kindTitle(kind, null)}
            </AppText>
          ) : null}
          <AppText textRole="caption" className="text-muted-foreground">
            {kindExplanation(kind, null)}
          </AppText>
        </View>
      ))}
      {props.strained.map((entry) => (
        <View key={entry.environmentId} className="gap-2 border-t border-border pt-2">
          <View className="gap-0.5">
            <AppText textRole="footnote" className="font-t3-medium text-foreground">
              {entry.label}
            </AppText>
            {kinds.length > 1 ? (
              <AppText textRole="caption" className="text-muted-foreground">
                {severeHostPressureKinds(entry.pressure)
                  .map((kind) => kindTitle(kind, null))
                  .join(" · ")}
              </AppText>
            ) : null}
          </View>
          <AgentRows entry={entry} />
        </View>
      ))}
    </>
  );
}

function AgentRows(props: { readonly entry: Strained }) {
  const rankedBy = hostPressureRanking(props.entry.pressure);
  return props.entry.pressure.heaviestAgents.map((agent, index) => (
    <HostPressureAgentRow
      key={agent.threadId ?? `${agent.agent}:${index}`}
      environmentId={props.entry.environmentId}
      agent={agent}
      rankedBy={rankedBy}
      canForceStop={props.entry.canForceStop}
    />
  ));
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
  readonly canForceStop: boolean;
}) {
  const threadId = props.agent.threadId;
  const thread = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(props.environmentId, threadId),
  );
  const openThread = useOpenLinkedThread();
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(props.environmentId),
  );
  const forceStopThread = useAtomCommand(orchestrationEnvironment.forceStopThread, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  const name =
    thread !== null
      ? threadDisplayTitle(thread)
      : threadId === null
        ? t("{agent} (shared)", { agent: props.agent.agent })
        : props.agent.agent;
  const usage = hostPressureAgentUsage(props.agent, props.rankedBy);
  const forceStop = async (target: NonNullable<typeof threadId>, runId: RunId | null) => {
    setStopping(true);
    const result = await forceStopThread({
      environmentId: props.environmentId,
      input: runId === null ? { threadId: target } : { threadId: target, runId },
    });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(t("Could not force stop the agent"));
    }
  };
  return (
    <View className="flex-row items-center gap-3">
      <Pressable
        accessibilityRole={threadId === null ? undefined : "link"}
        disabled={threadId === null}
        onPress={() =>
          threadId === null
            ? undefined
            : openThread({ environmentId: props.environmentId, threadId })
        }
        className="min-w-0 flex-1 active:opacity-70"
      >
        <AppText textRole="footnote" numberOfLines={1} className="text-foreground">
          {name}
        </AppText>
      </Pressable>
      <AppText textRole="footnote" className="text-muted-foreground tabular-nums">
        {usage}
      </AppText>
      {threadId !== null && props.canForceStop && permitted ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Force stop {name}", { name })}
          disabled={stopping}
          hitSlop={8}
          onPress={() => {
            // The server targets the active run, else the latest that started, and refuses a
            // stale id as superseded. Binding it means a run started while the dialog was open
            // is never the one stopped; a thread that never ran is stopped by thread alone.
            const latestRun = thread?.latestRun ?? null;
            const runId =
              latestRun !== null && latestRun.status !== "queued" ? latestRun.runId : null;
            Dialog.confirm({
              title: t("Force stop the agent?"),
              message: t("Force stop kills {name}'s processes and ends its turn.", { name }),
              confirmText: t("Force stop"),
              destructive: true,
              onConfirm: () => void forceStop(threadId, runId),
            });
          }}
          className={`active:opacity-70 ${stopping ? "opacity-50" : ""}`}
        >
          <AppText textRole="footnote" className="font-t3-medium text-danger-foreground">
            {stopping ? t("Stopping...") : t("Force stop")}
          </AppText>
        </Pressable>
      ) : null}
    </View>
  );
}
