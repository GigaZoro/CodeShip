import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { clearSearchOnEscape } from "~/lib/clearSearchOnEscape";
import { t, tn, tx } from "~/i18n";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ContextMenuSource } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { Spinner } from "~/components/ui/spinner";
import { ArchiveIcon, ArchiveRestoreIcon, SearchIcon, Trash2Icon } from "lucide-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { makeArchivedThreadsViewKey } from "@t3tools/client-runtime/state/threads";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSettingsScope } from "./SettingsScopeContext";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readLocalApi } from "../../localApi";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentsWithScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { ProjectFavicon } from "../ProjectFavicon";

const SEARCH_DEBOUNCE_MS = 250;

const rowKey = (row: ArchivedRow) => `${row.thread.environmentId}:${row.thread.id}`;

/** What the last batch restore did, announced to assistive technology and shown in the bar. */
type RestoreStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly total: number }
  | { readonly kind: "done"; readonly restored: number; readonly failed: number };

const DISABLED_SELECTOR = ":disabled, [aria-disabled='true'], [data-disabled]";
const PANEL_SELECTOR = "[data-archived-panel]";
const isDisabledControl = (element: Element) => element.matches(DISABLED_SELECTOR);

function projectIdsByEnvironment(
  members: ReadonlyArray<{ readonly environmentId: string; readonly id: ProjectId }>,
) {
  const byEnvironment: Record<string, ProjectId[]> = {};
  for (const member of members) (byEnvironment[member.environmentId] ??= []).push(member.id);
  return byEnvironment;
}

interface ArchivedRow {
  readonly thread: EnvironmentThreadShell;
  readonly project: (OrchestrationProjectShell & { readonly environmentId: EnvironmentId }) | null;
  readonly environmentLabel: string;
}

function addFailureToast(title: string, description?: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

function showFailure(result: AtomCommandResult<unknown, unknown>, title: string) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  addFailureToast(title, thrownErrorMessage(error, t) ?? t("An error occurred."));
}

function ArchivedThreadRow(props: {
  readonly row: ArchivedRow;
  readonly showProject: boolean;
  readonly showEnvironment: boolean;
  readonly onChanged: () => void;
  readonly canOperate: boolean;
  readonly selected: boolean;
  readonly onSelectedChange: (selected: boolean) => void;
  /** The panel owns one in-flight guard per thread, shared by this row's actions and the batch. */
  readonly busy: boolean;
  readonly isBusy: () => boolean;
  /** A running batch owns the selection; the checkbox is locked until it settles. */
  readonly selectionLocked: boolean;
  /** Whether this thread is still in the current archive, eligible and not in flight. */
  readonly canAct: () => boolean;
  readonly onStaleAction: () => void;
  readonly claim: () => boolean;
  readonly release: () => void;
}) {
  const { thread, project, environmentLabel } = props.row;
  const navigate = useNavigate();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const { canOperate, busy } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const runExclusive = async (
    title: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (!props.claim()) return;
    const result = await settlePromise(async () => {
      const result = await action();
      if (result._tag === "Success") props.onChanged();
      return result;
    }).finally(props.release);
    showFailure(result._tag === "Failure" ? result : result.value, title);
  };
  const unarchive = () =>
    runExclusive(t("Failed to unarchive thread"), () => unarchiveThread(threadRef));
  const remove = () =>
    runExclusive(t("Failed to delete thread"), () =>
      confirmAndDeleteThread(threadRef, { title: threadDisplayTitle(thread) }),
    );
  const openContextMenu = async (position: { x: number; y: number }, source: ContextMenuSource) => {
    const api = readLocalApi();
    if (!api || props.isBusy()) return;
    const clicked = await api.contextMenu.show(
      [
        { id: "open", label: t("Open") },
        ...(canOperate
          ? [
              { id: "unarchive", label: t("Unarchive") },
              { id: "delete", label: t("Delete"), destructive: true },
            ]
          : []),
      ],
      position,
      source,
    );
    if (clicked === "open") {
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    } else if (clicked === "unarchive" || clicked === "delete") {
      // The menu may have been open while a batch, another action or a refresh changed the thread.
      if (!props.canAct()) {
        props.onStaleAction();
        return;
      }
      await (clicked === "unarchive" ? unarchive() : remove());
    }
  };

  return (
    <SettingsRow
      onContextMenu={(event) => {
        event.preventDefault();
        const position = { x: event.clientX, y: event.clientY };
        void settlePromise(() => openContextMenu(position, contextMenuSourceOf(event))).then(
          (result) => showFailure(result, t("Archived thread action failed")),
        );
      }}
      title={
        <span className="flex min-w-0 items-center gap-2.5">
          <Checkbox
            aria-label={t("Select {title}", { title: threadDisplayTitle(thread) })}
            checked={props.selected}
            disabled={!canOperate || busy || props.selectionLocked}
            onCheckedChange={(checked) => props.onSelectedChange(checked)}
          />
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(threadRef)}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {threadDisplayTitle(thread)}
          </Link>
        </span>
      }
      description={
        <span className="flex min-w-0 items-center gap-1.5">
          {props.showProject && project ? (
            <>
              <ProjectFavicon project={project} className="size-3.5 shrink-0" />
              <span className="truncate">{project.title}</span>
              <span aria-hidden>·</span>
            </>
          ) : null}
          {props.showEnvironment ? (
            <>
              <span className="truncate">{environmentLabel}</span>
              <span aria-hidden>·</span>
            </>
          ) : null}
          <span className="shrink-0">
            {tx("Archived {archived}", {
              archived: <RelativeTime timestamp={thread.archivedAt ?? thread.createdAt} />,
            })}
          </span>
        </span>
      }
      control={
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canOperate || busy}
            onClick={() => void unarchive()}
          >
            <ArchiveRestoreIcon aria-hidden />
            <span>{t("Unarchive")}</span>
          </Button>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-destructive"
                  size="icon-sm"
                  disabled={!canOperate || busy}
                  aria-label={t('Delete "{title}"', { title: threadDisplayTitle(thread) })}
                  onClick={() => void remove()}
                />
              }
            >
              <Trash2Icon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup side="top">{t("Delete")}</TooltipPopup>
          </Tooltip>
        </div>
      }
    />
  );
}

export function ArchivedThreadsPanel() {
  const { scope, environments } = useSettingsScope();
  const { unarchiveThread } = useThreadActions();
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const emptyHeadingRef = useRef<HTMLSpanElement>(null);
  const hadRowsRef = useRef(false);
  const [restoreStatus, setRestoreStatus] = useState<RestoreStatus>({ kind: "idle" });
  // A dropped menu choice is announced beside the batch status, never in place of it: the batch
  // lock derives from the status, so overwriting a running batch would unlock the selection.
  const [staleNotice, setStaleNotice] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastPanelFocusRef = useRef<Element | null>(null);
  const [query, setQuery] = useState("");
  const searchedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const scopedToProjects = scope.kind === "project" || scope.kind === "checkout";
  const projectIds = scopedToProjects ? projectIdsByEnvironment(scope.members) : undefined;
  const view = { environmentIds: scope.environmentIds, query: searchedQuery, projectIds };
  // More pages stay loaded only for the search and scope they were loaded for.
  const viewKey = makeArchivedThreadsViewKey(view);
  const [loaded, setLoaded] = useState({ viewKey, pages: 1 });
  const pages = loaded.viewKey === viewKey ? loaded.pages : 1;
  const archive = useArchivedThreadSnapshots({ ...view, pages });

  const environmentLabels = new Map(
    environments.map((environment) => {
      const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
      return [environment.environmentId, secondary ? `${primary} (${secondary})` : primary];
    }),
  );
  const rows: ArchivedRow[] = archive.snapshots
    .flatMap(({ environmentId, snapshot }) => {
      const projects = new Map(snapshot.projects.map((project) => [project.id, project]));
      return snapshot.threads.map((shell) => {
        const project = projects.get(shell.projectId);
        return {
          thread: presentThreadShell(environmentId, shell),
          project: project === undefined ? null : { ...project, environmentId },
          environmentLabel: environmentLabels.get(environmentId) ?? environmentId,
        };
      });
    })
    .toSorted((left, right) => {
      const leftKey = left.thread.archivedAt ?? left.thread.createdAt;
      const rightKey = right.thread.archivedAt ?? right.thread.createdAt;
      return rightKey.localeCompare(leftKey) || left.thread.id.localeCompare(right.thread.id);
    });
  // Rows that left the list (restored elsewhere, or out of the search) cannot stay selected.
  const operable = useEnvironmentsWithScope(
    archive.snapshots.map(({ environmentId }) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const selectableRows = rows.filter((row) => operable.has(row.thread.environmentId));
  const selectableKeys = new Set(selectableRows.map(rowKey));
  // Search, scope, refresh and revoked grants change what is shown; a thread that is no longer
  // shown and eligible must not stay selected, or it would silently return with the next batch.
  if (!archive.isLoading && [...selectedKeys].some((key) => !selectableKeys.has(key))) {
    setSelectedKeys(new Set([...selectedKeys].filter((key) => selectableKeys.has(key))));
  }
  const selectedRows = selectableRows.filter((row) => selectedKeys.has(rowKey(row)));
  const restoring = restoreStatus.kind === "running";
  const allSelected = selectedRows.length > 0 && selectedRows.length === selectableRows.length;
  const claim = (keys: ReadonlyArray<string>) => {
    const claimed = keys.filter((key) => !inFlightRef.current.has(key));
    for (const key of claimed) inFlightRef.current.add(key);
    if (claimed.length > 0) setBusyKeys(new Set(inFlightRef.current));
    return claimed;
  };
  const release = (keys: ReadonlyArray<string>) => {
    for (const key of keys) inFlightRef.current.delete(key);
    setBusyKeys(new Set(inFlightRef.current));
  };
  // Read by menu choices that resolve later, so they judge the thread by what is shown now.
  const actionableKeysRef = useRef<ReadonlySet<string>>(selectableKeys);
  // A layout effect publishes before any promise that resolved after this commit can run; the
  // cleanup keeps an unmounted panel from vouching for threads it no longer shows.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the latest eligible keys to menu choices that resolve after this commit
  useLayoutEffect(() => {
    actionableKeysRef.current = selectableKeys;
    return () => {
      actionableKeysRef.current = new Set();
    };
  });
  const setRowSelected = (key: string, selected: boolean) => {
    setRestoreStatus({ kind: "idle" });
    setStaleNotice(false);
    // Built on the previous keys: a selected row hidden by a partial refresh stays selected.
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (selected) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const restoreSelected = async () => {
    const claimed = new Set(claim(selectedRows.map(rowKey)));
    // A row action already running owns its thread; the batch leaves it out.
    const batch = selectedRows.filter((row) => claimed.has(rowKey(row)));
    if (batch.length === 0) return;
    setStaleNotice(false);
    setRestoreStatus({ kind: "running", total: batch.length });
    // `.finally` rather than try/finally: React Compiler cannot compile try without catch.
    await restoreBatch(batch).finally(() => release([...claimed]));
  };
  const restoreBatch = async (batch: ReadonlyArray<(typeof selectedRows)[number]>) => {
    const outcomes = await Promise.all(
      batch.map(async (row) => {
        const outcome = await settlePromise(() =>
          unarchiveThread(scopeThreadRef(row.thread.environmentId, row.thread.id)),
        );
        const result = outcome._tag === "Failure" ? outcome : outcome.value;
        return { key: rowKey(row), result, failed: result._tag === "Failure" };
      }),
    );
    const failures = outcomes.filter((outcome) => outcome.failed);
    // Restored threads leave the selection; failed ones stay so one click retries exactly them.
    const restoredKeys = new Set(
      outcomes.filter((outcome) => !outcome.failed).map((outcome) => outcome.key),
    );
    setSelectedKeys((previous) => new Set([...previous].filter((key) => !restoredKeys.has(key))));
    setRestoreStatus({
      kind: "done",
      restored: outcomes.length - failures.length,
      failed: failures.length,
    });
    archive.refresh();
    if (failures.length > 0) {
      const title = tn(
        failures.length,
        "Failed to unarchive {count} thread",
        "Failed to unarchive {count} threads",
      );
      const firstFailure = failures.find((outcome) => !isAtomCommandInterrupted(outcome.result));
      // With every failure interrupted there is no error worth showing, but the user still hears it.
      if (firstFailure !== undefined) showFailure(firstFailure.result, title);
      else addFailureToast(title);
    }
  };
  const batchStatusText =
    restoreStatus.kind === "running"
      ? tn(restoreStatus.total, "Restoring {count} thread…", "Restoring {count} threads…")
      : restoreStatus.kind === "done"
        ? [
            restoreStatus.restored > 0
              ? tn(restoreStatus.restored, "Restored {count} thread.", "Restored {count} threads.")
              : null,
            restoreStatus.failed > 0
              ? tn(
                  restoreStatus.failed,
                  "{count} thread could not be restored and stays selected.",
                  "{count} threads could not be restored and stay selected.",
                )
              : null,
          ]
            .filter((part) => part !== null)
            .join(" ")
        : selectedRows.length > 0
          ? tn(selectedRows.length, "{count} thread selected", "{count} threads selected")
          : "";
  const restoreStatusText = [
    batchStatusText,
    staleNotice ? t("That thread changed while the menu was open, so nothing was done.") : "",
  ]
    .filter((part) => part !== "")
    .join(" ");
  const showEnvironment = new Set(rows.map((row) => row.thread.environmentId)).size > 1;
  const searching = searchedQuery.length > 0;
  const initialLoad = archive.isLoading && rows.length === 0;
  const archiveSetting = searchableSetting("archive");

  // Restoring the last row unmounts the control that had focus; hand focus to the empty state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus after the focused row unmounts
  useEffect(() => {
    if (rows.length > 0) {
      hadRowsRef.current = true;
      return;
    }
    // A refresh can empty the list for a moment; judge focus only once the result settles.
    if (initialLoad) return;
    const focusLost = document.activeElement === null || document.activeElement === document.body;
    if (hadRowsRef.current && !initialLoad && focusLost) emptyHeadingRef.current?.focus();
    hadRowsRef.current = false;
  }, [rows.length, initialLoad]);

  // A control that disables itself (Restore when a batch starts, a checkbox when a grant changes)
  // drops keyboard focus to the body while rows remain; keep it in the panel on the search field,
  // a visible control that stays enabled while a batch runs.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus after the focused control became disabled or unmounted
  useLayoutEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      lastPanelFocusRef.current = target?.closest(PANEL_SELECTOR) ? target : null;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus after the focused control became disabled or unmounted
  useLayoutEffect(() => {
    // An emptied list has its own focus hand-off above.
    if (rows.length === 0) {
      lastPanelFocusRef.current = null;
      return;
    }
    const active = document.activeElement;
    const last = lastPanelFocusRef.current;
    const onDisabledControl =
      active !== null && active.closest(PANEL_SELECTOR) !== null && isDisabledControl(active);
    const fellToBody =
      (active === null || active === document.body) &&
      last !== null &&
      (!last.isConnected || isDisabledControl(last));
    if (onDisabledControl || fellToBody) {
      lastPanelFocusRef.current = null;
      searchInputRef.current?.focus();
    }
  });

  const searchField = (
    <InputGroup className="w-44 sm:w-56">
      <InputGroupAddon>
        <SearchIcon aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        ref={searchInputRef}
        type="search"
        size="sm"
        aria-label={t("Search archived threads")}
        placeholder={t("Search archived threads")}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) =>
          clearSearchOnEscape(event, query, () => {
            setQuery("");
          })
        }
      />
    </InputGroup>
  );

  return (
    <SettingsPageContainer scopeLead={t("Showing archived threads for")}>
      {/* Mounted for the whole page: emptying the list must not drop the announcement with it. */}
      <p role="status" className="sr-only">
        {restoreStatusText}
      </p>
      <SettingsSection
        data-archived-panel=""
        id={initialLoad ? undefined : archiveSetting.id}
        title={archiveSetting.title}
        headerAction={searchField}
      >
        {rows.length === 0 ? (
          <SettingsRow
            title={
              <span
                ref={emptyHeadingRef}
                tabIndex={-1}
                className="inline-flex items-center gap-2 outline-none"
              >
                {initialLoad ? (
                  <Spinner size="sm" tone="muted" />
                ) : (
                  <ArchiveIcon className="size-3.5 text-muted-foreground" />
                )}
                {initialLoad
                  ? t("Loading archived threads")
                  : archive.error
                    ? t("Could not load archived threads")
                    : searching
                      ? t("No matching archived threads")
                      : t("No archived threads")}
              </span>
            }
            description={
              initialLoad
                ? t("Checking connected environments.")
                : (archive.error ??
                  (searching ? t("Try another search.") : t("Archived threads will appear here.")))
            }
          />
        ) : (
          <>
            <div className="flex min-h-11 items-center gap-3 border-b border-border/60 px-3 py-1.5 sm:px-4">
              <Checkbox
                aria-label={t("Select all archived threads")}
                checked={allSelected}
                indeterminate={selectedRows.length > 0 && !allSelected}
                disabled={selectableRows.length === 0 || restoring}
                onCheckedChange={(checked) => {
                  setRestoreStatus({ kind: "idle" });
                  setStaleNotice(false);
                  // Toggle only what is visible: a selection a partial refresh is hiding stays.
                  setSelectedKeys((previous) => {
                    const next = new Set(previous);
                    for (const key of selectableKeys) {
                      if (checked) next.add(key);
                      else next.delete(key);
                    }
                    return next;
                  });
                }}
              />
              {/* The bar is always laid out, so selecting never moves the rows below it. */}
              <p aria-hidden className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {restoreStatusText}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={selectedRows.length === 0 || restoring}
                onClick={() => void restoreSelected()}
              >
                {restoring ? (
                  <Spinner size="sm" tone="muted" />
                ) : (
                  <ArchiveRestoreIcon aria-hidden />
                )}
                {t("Restore {count}", { count: selectedRows.length })}
              </Button>
            </div>
            {rows.map((row) => (
              <ArchivedThreadRow
                key={rowKey(row)}
                row={row}
                showProject={!scopedToProjects}
                showEnvironment={showEnvironment}
                onChanged={archive.refresh}
                canOperate={operable.has(row.thread.environmentId)}
                selected={selectedKeys.has(rowKey(row))}
                onSelectedChange={(selected) => setRowSelected(rowKey(row), selected)}
                busy={busyKeys.has(rowKey(row))}
                selectionLocked={restoring}
                canAct={() =>
                  actionableKeysRef.current.has(rowKey(row)) &&
                  !inFlightRef.current.has(rowKey(row))
                }
                onStaleAction={() => setStaleNotice(true)}
                isBusy={() => inFlightRef.current.has(rowKey(row))}
                claim={() => claim([rowKey(row)]).length > 0}
                release={() => release([rowKey(row)])}
              />
            ))}
          </>
        )}
        {rows.length > 0 && archive.error ? (
          <SettingsRow
            title={t("Could not load every archive")}
            description={archive.error}
            control={
              <Button type="button" variant="outline" size="sm" onClick={archive.refresh}>
                {t("Try again")}
              </Button>
            }
          />
        ) : null}
      </SettingsSection>
      {archive.hasMore ? (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={archive.isLoading}
            onClick={() => setLoaded({ viewKey, pages: pages + 1 })}
          >
            {archive.isLoading ? <Spinner size="sm" tone="muted" /> : null}
            {t("Load more")}
          </Button>
        </div>
      ) : null}
    </SettingsPageContainer>
  );
}
