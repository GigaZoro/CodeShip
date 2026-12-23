import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  WorktreeQueueEntry,
  WorktreeQueuePage,
  WorktreeQueueQuery,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { msg, t } from "~/i18n";
import { useNowMinute } from "../../hooks/useNowMinute";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { supportsCapabilities } from "./SettingScope";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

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

export function WorktreeQueuePanel() {
  const { connectedEnvironments } = useSettingsScope();
  const machines = connectedEnvironments.filter((environment) =>
    supportsCapabilities(environment, ["worktreeQueue"]),
  );
  if (!machines.length) return null;
  return (
    <SettingsSection id="storage-worktree-queue" title={t("Worktree queue")}>
      {machines.map((machine) => (
        <PermittedQueue
          key={machine.environmentId}
          environmentId={machine.environmentId}
          machine={settingsScopeEnvironmentLabel(machine, connectedEnvironments)}
          unloadsIdle={supportsCapabilities(machine, ["automaticWorktrees"])}
        />
      ))}
    </SettingsSection>
  );
}

function PermittedQueue({
  environmentId,
  machine,
  unloadsIdle,
}: {
  environmentId: EnvironmentId;
  machine: string;
  unloadsIdle: boolean;
}) {
  const canRead = useAtomValue(serverEnvironment.worktreeQueue.permissionAtom(environmentId));
  const canChange = useAtomValue(
    serverEnvironment.worktreeQueueAction.permissionAtom(environmentId),
  );
  if (!canRead) return null;
  return (
    <MachineQueue
      key={String(canChange)}
      environmentId={environmentId}
      machine={machine}
      unloadsIdle={unloadsIdle}
      canChange={canChange}
    />
  );
}

function MachineQueue({
  environmentId,
  machine,
  unloadsIdle,
  canChange,
}: {
  environmentId: EnvironmentId;
  machine: string;
  unloadsIdle: boolean;
  canChange: boolean;
}) {
  const navigate = useNavigate();
  const read = useAtomCommand(serverEnvironment.worktreeQueue);
  const change = useAtomCommand(serverEnvironment.worktreeQueueAction);
  const [page, setPage] = useState<{ query: WorktreeQueueQuery; data: WorktreeQueuePage } | null>(
    null,
  );
  const [search, setSearch] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState<WorktreeQueueEntry | null>(null);
  const request = useRef<AbortController | null>(null);
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Abort the machine's RPC on unmount so a late response cannot navigate away.
  useEffect(() => () => request.current?.abort(), []);

  const load = async (query: WorktreeQueueQuery, entry?: WorktreeQueueEntry) => {
    if (pending || (entry && !canChange)) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailure(null);
    const { signal } = controller;
    if (entry?.action) {
      const { action, threadId, generation } = entry;
      const result = await change(
        { environmentId, input: { action, threadId, generation } },
        { signal },
      );
      if (signal.aborted) return;
      if (result._tag !== "Success") {
        setPending(false);
        if (!isAtomCommandInterrupted(result)) {
          setFailure(
            thrownErrorMessage(squashAtomCommandFailure(result), t) ??
              t("Could not update the worktree. Refresh and try again."),
          );
        }
        return;
      }
      if (action === "resume") {
        setPending(false);
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
        });
        return;
      }
    }

    const result = await read({ environmentId, input: query }, { signal });
    if (signal.aborted) return;
    setPending(false);
    if (result._tag === "Success") setPage({ query, data: result.value });
    else if (!isAtomCommandInterrupted(result)) {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), t) ??
          t("Could not load the worktree queue."),
      );
    }
  };
  const firstPage = search.trim() ? { search: search.trim() } : {};
  return (
    <>
      <SettingsRow
        title={machine}
        description={
          <>
            {t(
              "Unload a worktree to free disk space. Its branch and saved commit stay on this machine. Resume opens the original chat. Setup runs on your next message.",
            )}
            {unloadsIdle && (
              <>
                {" "}
                {t("Idle worktrees unload automatically unless cleanup is off for their project.")}
              </>
            )}
          </>
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            {page && (
              <Button
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() => {
                  setPage(null);
                  setSearch("");
                  setFailure(null);
                }}
              >
                {t("Hide queue")}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              aria-disabled={pending}
              onClick={() => void load(page?.query ?? {})}
            >
              {pending ? t("Loading…") : page ? t("Refresh") : t("Show queue")}
            </Button>
          </div>
        }
      />
      {failure && (
        <p
          role="alert"
          className="px-3 py-2 text-sm wrap-anywhere text-destructive-foreground sm:px-4"
        >
          {failure}
        </p>
      )}
      {page && (
        <>
          <form
            className="flex items-center gap-2 px-3 py-2.5 sm:px-4"
            onSubmit={(event) => {
              event.preventDefault();
              void load(firstPage);
            }}
          >
            <div className="min-w-0 flex-1">
              <Input
                type="search"
                aria-label={t("Search worktrees")}
                placeholder={t("Search by branch, project or chat")}
                maxLength={256}
                readOnly={pending}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <Button type="submit" variant="outline" size="sm" aria-disabled={pending}>
              {t("Search")}
            </Button>
          </form>
          {page.data.entries.length === 0 && (
            <p role="status" className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
              {page.query.search ? t("No matching worktrees.") : t("No worktrees on this page.")}
            </p>
          )}
          {page.data.entries.map((entry) => (
            <SettingsRow
              key={entry.threadId}
              title={<code className="wrap-anywhere select-text">{entry.branch}</code>}
              status={t(STATES[entry.state])}
              description={
                <span className="block space-y-1 wrap-anywhere select-text">
                  <span className="block">
                    {entry.project} · {entry.title}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2">
                    {entry.head && (
                      <SharedTooltipTrigger render={<code />} label={entry.head}>
                        {entry.head.slice(0, 8)}
                      </SharedTooltipTrigger>
                    )}
                    <time dateTime={entry.lastActivity}>
                      {formatRelativeTimeLabel(entry.lastActivity, now)}
                    </time>
                    {entry.hasBackup && <span>{t("Ignored files backed up locally")}</span>}
                  </span>
                  {entry.hold && <span className="block text-foreground">{entry.hold}</span>}
                  {entry.state === "queued" && (
                    <span className="block">
                      {t("Waiting for cleanup. Refresh in a minute to check progress.")}
                    </span>
                  )}
                </span>
              }
              control={
                canChange &&
                entry.action && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={failure !== null}
                    aria-disabled={pending}
                    aria-label={
                      entry.action === "resume"
                        ? t("Resume {branch}", { branch: entry.branch })
                        : entry.action === "cancel"
                          ? t("Cancel unload for {branch}", { branch: entry.branch })
                          : t("Unload {branch}", { branch: entry.branch })
                    }
                    onClick={() => {
                      if (entry.action !== "unload") void load(page.query, entry);
                      else if (!pending) setConfirm(entry);
                    }}
                  >
                    {entry.action === "resume"
                      ? t("Resume")
                      : entry.action === "cancel"
                        ? t("Cancel unload")
                        : t("Unload")}
                  </Button>
                )
              }
            />
          ))}
          {(page.query.after || page.data.next) && (
            <div className="flex items-center justify-end gap-2 px-3 py-2.5 sm:px-4">
              {page.query.after && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-disabled={pending}
                  onClick={() => void load(page.query.search ? { search: page.query.search } : {})}
                >
                  {t("First page")}
                </Button>
              )}
              {page.data.next && (
                <Button
                  size="sm"
                  variant="outline"
                  aria-disabled={pending}
                  onClick={() => void load({ ...page.query, after: page.data.next! })}
                >
                  {t("Next page")}
                </Button>
              )}
            </div>
          )}
          {canChange && (
            <AlertDialog
              open={confirm !== null}
              onOpenChange={(open) => {
                if (!open) setConfirm(null);
              }}
            >
              <AlertDialogPopup>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    <span className="wrap-anywhere">
                      {t("Unload {branch}?", { branch: confirm?.branch ?? "" })}
                    </span>
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {t(
                      "Save commit {commit} on {machine} and queue the working folder for removal after safety checks. Nothing is uploaded. You can cancel until cleanup starts.",
                      {
                        commit: confirm?.head?.slice(0, 8) ?? "HEAD",
                        machine,
                      },
                    )}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose render={<Button variant="outline" />}>
                    {t("Cancel")}
                  </AlertDialogClose>
                  <Button
                    disabled={!confirm || pending}
                    onClick={() => {
                      if (!confirm) return;
                      setConfirm(null);
                      void load(page.query, confirm);
                    }}
                  >
                    {t("Unload worktree")}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogPopup>
            </AlertDialog>
          )}
        </>
      )}
    </>
  );
}
