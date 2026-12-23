import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  WorktreeQueueEntry,
  WorktreeQueuePage,
  WorktreeQueueQuery,
} from "@t3tools/contracts/settings";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { getFormattingLocale, msg, t } from "../../../lib/i18n";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsSection } from "./SettingsSection";

const STATES = {
  local: msg("On disk"),
  parked: msg("Parked"),
  queued: msg("Unload queued"),
  saved: msg("Saved locally"),
  missing: msg("Folder missing"),
  held: msg("On hold"),
  released: msg("Released"),
  restoring: msg("Restoring…"),
} as const;

export function WorktreeQueueSection({ environment }: { readonly environment: SettingsTarget }) {
  const { environmentId } = environment;
  const canRead = useAtomValue(serverEnvironment.worktreeQueue.permissionAtom(environmentId));
  const canAct = useAtomValue(serverEnvironment.worktreeQueueAction.permissionAtom(environmentId));
  return canRead ? (
    <MachineQueue key={String(canAct)} environment={environment} canAct={canAct} />
  ) : null;
}

function MachineQueue({
  environment,
  canAct,
}: {
  readonly environment: SettingsTarget;
  readonly canAct: boolean;
}) {
  const { environmentId, label: machine } = environment;
  const unloadsIdle =
    environment.serverConfig?.environment.capabilities.automaticWorktrees === true;
  const read = useAtomCommand(serverEnvironment.worktreeQueue, { reportFailure: false });
  const change = useAtomCommand(serverEnvironment.worktreeQueueAction, { reportFailure: false });
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const [page, setPage] = useState<{ query: WorktreeQueueQuery; data: WorktreeQueuePage } | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Native dialogs can outlive their machine. Invalidate their callbacks and pending RPCs together.
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const load = (query: WorktreeQueueQuery, entry?: WorktreeQueueEntry) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || inFlight.current || (entry && !canAct)) return;
    inFlight.current = true;
    setPending(true);
    setFailure(null);
    const run = async () => {
      if (entry?.action) {
        const { threadId, generation, action } = entry;
        const result = await change(
          { environmentId, input: { threadId, generation, action } },
          { signal },
        );
        if (signal.aborted) return;
        if (result._tag !== "Success") {
          if (!isAtomCommandInterrupted(result)) {
            setFailure(
              thrownErrorMessage(squashAtomCommandFailure(result), t) ??
                t("Could not update the worktree. Refresh and try again."),
            );
          }
          return;
        }
        if (action === "resume") {
          setPage(null);
          if (navigation.isFocused())
            selectDetail({ name: "Thread", params: { environmentId, threadId } });
          return;
        }
      }
      const result = await read({ environmentId, input: query }, { signal });
      if (signal.aborted) return;
      if (result._tag === "Success") setPage({ query, data: result.value });
      else if (!isAtomCommandInterrupted(result)) {
        setFailure(
          thrownErrorMessage(squashAtomCommandFailure(result), t) ??
            t("Could not load the worktree queue."),
        );
      }
    };
    return run().finally(() => {
      inFlight.current = false;
      if (!signal.aborted) setPending(false);
    });
  };

  const act = (entry: WorktreeQueueEntry) => {
    if (!page || !canAct || !entry.action || pending || failure) return;
    if (entry.action !== "unload") return void load(page.query, entry);
    Dialog.confirm({
      title: t("Unload {branch}?", { branch: entry.branch }),
      message: t(
        "Save commit {commit} on {machine} and queue the working folder for removal after safety checks. Nothing is uploaded. You can cancel until cleanup starts.",
        { commit: entry.head?.slice(0, 8) ?? "HEAD", machine },
      ),
      confirmText: t("Unload worktree"),
      destructive: true,
      onConfirm: () => void load(page.query, entry),
    });
  };
  const search = () =>
    Dialog.prompt({
      title: t("Search worktrees"),
      initialValue: page?.query.search ?? "",
      confirmText: t("Search"),
      onConfirm: (text) => {
        const query = text.trim().slice(0, 256);
        void load(query ? { search: query } : {});
      },
    });

  return (
    <SettingsSection title={t("Worktree queue")}>
      <View className="gap-2 px-4 py-3">
        <View className="flex-row items-center gap-2">
          <Text className="min-w-0 flex-1 font-t3-medium">{machine}</Text>
          <Button
            label={page ? t("Hide queue") : t("Show queue")}
            loading={pending}
            onPress={() => {
              if (page) {
                setPage(null);
                setFailure(null);
              } else void load({});
            }}
          />
        </View>
        {page ? (
          <>
            <Text textRole="footnote" className="text-foreground-muted">
              {t(
                "Unload a worktree to free disk space. Its branch and saved commit stay on this machine. Resume opens the original chat. Setup runs on your next message.",
              )}
              {unloadsIdle ? (
                <>
                  {" "}
                  {t(
                    "Idle worktrees unload automatically unless cleanup is off for their project.",
                  )}
                </>
              ) : null}
            </Text>
            <View className="flex-row gap-2">
              <Button
                tone="text"
                label={t("Refresh")}
                disabled={pending}
                onPress={() => void load(page.query)}
              />
              <Button tone="text" label={t("Search")} disabled={pending} onPress={search} />
            </View>
            {page.query.search ? <Text selectable>{page.query.search}</Text> : null}
          </>
        ) : null}
        {failure ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="text-sm text-destructive"
          >
            {failure}
          </Text>
        ) : null}
        {page?.data.entries.length === 0 ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {page.query.search ? t("No matching worktrees.") : t("No worktrees on this page.")}
          </Text>
        ) : null}
      </View>
      {page?.data.entries.map((entry) => (
        <View key={entry.threadId} className="gap-1 border-t border-border-subtle px-4 py-3">
          <Text selectable className="font-mono text-sm">
            {entry.branch}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {[entry.project, entry.title].join(" · ")}
          </Text>
          <Text textRole="footnote" accessibilityLiveRegion="polite">
            {[
              t(STATES[entry.state]),
              entry.head?.slice(0, 8),
              new Date(entry.lastActivity).toLocaleDateString(getFormattingLocale()),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          {entry.hasBackup ? (
            <Text textRole="footnote">{t("Ignored files backed up locally")}</Text>
          ) : null}
          {entry.hold ? <Text textRole="footnote">{entry.hold}</Text> : null}
          {entry.state === "queued" ? (
            <Text textRole="footnote">
              {t("Waiting for cleanup. Refresh in a minute to check progress.")}
            </Text>
          ) : null}
          {canAct && entry.action ? (
            <Button
              tone="text"
              label={
                entry.action === "resume"
                  ? t("Resume")
                  : entry.action === "cancel"
                    ? t("Cancel unload")
                    : t("Unload")
              }
              accessibilityLabel={
                entry.action === "resume"
                  ? t("Resume {branch}", { branch: entry.branch })
                  : entry.action === "cancel"
                    ? t("Cancel unload for {branch}", { branch: entry.branch })
                    : t("Unload {branch}", { branch: entry.branch })
              }
              disabled={pending || failure !== null}
              onPress={() => act(entry)}
            />
          ) : null}
        </View>
      ))}
      {page && (page.query.after || page.data.next) ? (
        <View className="gap-2 border-t border-border-subtle px-4 py-3">
          {page.query.after ? (
            <Button
              label={t("First page")}
              tone="text"
              disabled={pending}
              onPress={() => void load(page.query.search ? { search: page.query.search } : {})}
            />
          ) : null}
          {page.data.next ? (
            <Button
              label={t("Next page")}
              disabled={pending}
              onPress={() => void load({ ...page.query, after: page.data.next! })}
            />
          ) : null}
        </View>
      ) : null}
    </SettingsSection>
  );
}
