import {
  PROVIDER_PLUGINS_PAGE_SIZE,
  type ProviderPlugin,
  type ProviderPluginsListResult,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { BlocksIcon, PlusIcon, RefreshCwIcon, SearchIcon, Trash2Icon } from "lucide-react";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { clearSearchOnEscape } from "~/lib/clearSearchOnEscape";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { readLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { comparePlugins, matchesPluginSearch, uniquePluginsById } from "./pluginsPage.logic";
import { failureMessage, reportFailure } from "../extensions/commandFailure";
import {
  differenceCounts,
  differencesOnlyActive,
  type ItemComparison,
  type ItemDifference,
  type PeerItems,
  peerCopiesByKey,
} from "../extensions/compareItems";
import {
  CompareMachinesToggle,
  DifferencesOnlyToggle,
  IdenticalItemsLine,
  PeerProgress,
  useCompareMachines,
  useShowIdentical,
} from "../extensions/DifferencesControls";
import { peerTargets, type PeerTarget } from "../extensions/peerTargets";
import { usePeerReads } from "../extensions/usePeerReads";
import { useRowChanges } from "../extensions/useRowChanges";
import {
  MachinePicker,
  ProviderListSkeleton,
  ProviderTargetAccounts,
  ProviderTargetIcon,
  ProviderTargetToggle,
  useProviderTargets,
  type ProviderTarget,
} from "../extensions/ProviderTargets";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Label } from "../ui/label";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { getFormattingLocale, msg, t, tn } from "~/i18n";

const SEARCH_DEBOUNCE_MS = 300;
const formatInstallCount = (count: number) =>
  new Intl.NumberFormat(getFormattingLocale(), { notation: "compact" }).format(count);

const FAILURE_FALLBACK = msg("The provider could not finish the change.");

const formatVersion = (version: string) => (/^\d/.test(version) ? `v${version}` : version);

const pluginLabel = (plugin: ProviderPlugin) => plugin.displayName ?? plugin.name;

interface PeerPlugins extends PeerItems<ProviderPlugin> {
  readonly failed: boolean;
}

/**
 * Peers are read without the search: whether a plugin is missing on a machine depends on what
 * is installed there, never on what the person typed. Only the installed list is compared, so
 * one available entry keeps the catalog read small.
 */
const readPeerPlugins = (peer: PeerTarget) =>
  serverEnvironment.providerPlugins({
    environmentId: peer.environmentId,
    input: { instanceId: peer.instanceId, query: "", limit: 1 },
  });

/** What another machine's copy sets up differently, one machine per line. */
function differenceText(difference: ItemDifference<ProviderPlugin>) {
  const { label, item } = difference;
  const setup = [
    item.version ? formatVersion(item.version) : t("no version"),
    item.enabled ? t("on") : t("off"),
  ].join(", ");
  return t("{machine}: {setup}", { machine: label, setup });
}

function PluginComparisonBadges(props: {
  readonly comparison: ItemComparison<ProviderPlugin> | undefined;
}) {
  const { comparison } = props;
  if (comparison === undefined) return null;
  return (
    <>
      {comparison.missingOn.length > 0 ? (
        <Badge size="sm" variant="warning">
          {t("Not on {machines}", { machines: comparison.missingOn.join(", ") })}
        </Badge>
      ) : null}
      {comparison.differentOn.length > 0 ? (
        <Tooltip>
          <TooltipTrigger render={<Badge size="sm" variant="outline" />}>
            {t("Differs on {machines}", {
              machines: comparison.differentOn.map((difference) => difference.label).join(", "),
            })}
          </TooltipTrigger>
          <TooltipPopup>
            <ul className="flex flex-col gap-0.5">
              {comparison.differentOn.map((difference) => (
                <li key={difference.label}>{differenceText(difference)}</li>
              ))}
            </ul>
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </>
  );
}

function PluginRow(props: {
  readonly plugin: ProviderPlugin;
  readonly marketplaceLabel: string;
  readonly comparison?: ItemComparison<ProviderPlugin> | undefined;
  readonly actions: ReactNode;
}) {
  const { plugin } = props;
  const version = plugin.version ? formatVersion(plugin.version) : null;
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3">
      <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
        <span className="font-medium text-sm">{pluginLabel(plugin)}</span>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs empty:hidden">
          {props.marketplaceLabel ? <span>{props.marketplaceLabel}</span> : null}
          {version ? <span className="font-mono">{version}</span> : null}
          {plugin.installCount ? (
            <span className="tabular-nums">
              {tn(plugin.installCount, "{count} install", "{count} installs", {
                count: formatInstallCount(plugin.installCount),
              })}
            </span>
          ) : null}
          <PluginComparisonBadges comparison={props.comparison} />
        </div>
        {plugin.description ? (
          <p className="line-clamp-2 text-muted-foreground text-xs">{plugin.description}</p>
        ) : null}
      </div>
      <div className="flex min-h-7 items-center justify-end gap-2">{props.actions}</div>
    </li>
  );
}

function AddMarketplaceDialog(props: {
  readonly target: ProviderTarget;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: () => void;
}) {
  const sourceId = useId();
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const addMarketplace = useAtomCommand(serverEnvironment.addProviderPluginMarketplace, {
    reportFailure: false,
  });
  const close = (open: boolean) => {
    if (adding) return;
    if (!open) {
      setSource("");
      setError(null);
    }
    props.onOpenChange(open);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (adding) return;
    const trimmed = source.trim();
    if (!trimmed) {
      setError(t("Enter a GitHub repository, a git URL, or a folder path."));
      return;
    }
    setAdding(true);
    setError(null);
    const result = await addMarketplace({
      environmentId: props.target.environmentId,
      input: { instanceId: props.target.provider.instanceId, source: trimmed },
    });
    setAdding(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: t("Added {name}", { name: result.value.marketplace }),
        description: t("Its plugins are listed under Available."),
      });
      setSource("");
      props.onOpenChange(false);
      props.onAdded();
      return;
    }
    setError(failureMessage(result, t(FAILURE_FALLBACK)));
  };

  return (
    <Dialog open={props.open} onOpenChange={close}>
      <DialogPopup className="sm:max-w-md">
        <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>{t("Add marketplace")}</DialogTitle>
            <DialogDescription>
              {t("{target} lists the plugins the marketplace offers, ready to install.", {
                target: props.target.label,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={sourceId}>{t("Source")}</Label>
              <Input
                id={sourceId}
                autoFocus
                placeholder={"owner/repo"}
                value={source}
                maxLength={2048}
                readOnly={adding}
                aria-invalid={error !== null}
                aria-describedby={error ? `${sourceId}-hint ${sourceId}-error` : `${sourceId}-hint`}
                onChange={(event) => {
                  setSource(event.currentTarget.value);
                  setError(null);
                }}
              />
              <p id={`${sourceId}-hint`} className="text-muted-foreground text-xs">
                {t(
                  "A GitHub repository, a git or https URL, or a folder path on the machine {provider} runs on.",
                  { provider: props.target.naming.title },
                )}
              </p>
              {error ? (
                <p
                  id={`${sourceId}-error`}
                  role="alert"
                  className="text-destructive-foreground text-xs"
                >
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              aria-disabled={adding}
              onClick={() => close(false)}
            >
              {t("Cancel")}
            </Button>
            <Button type="submit" aria-disabled={adding}>
              {adding ? <Spinner /> : null}
              {t("Add marketplace")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function ProviderPluginsPanel(props: {
  readonly target: ProviderTarget;
  readonly peers: ReadonlyArray<PeerTarget>;
  readonly showIdentical: boolean;
  readonly onShowIdenticalChange: (showIdentical: boolean) => void;
}) {
  const { target, showIdentical, onShowIdenticalChange } = props;
  const { environmentId } = target;
  const instanceId = target.provider.instanceId;
  const providerName = target.naming.title;
  const canManage = useAtomValue(
    serverEnvironment.installProviderPlugin.permissionAtom(environmentId),
  );
  const [search, setSearch] = useState<{
    readonly text: string;
    readonly submitted: string;
    readonly typedAt: number | null;
  }>({ text: "", submitted: "", typedAt: null });
  const typingSettled = useDeadlinePassed(
    search.typedAt === null ? null : search.typedAt + SEARCH_DEBOUNCE_MS,
  );
  const query = typingSettled ? search.text.trim() : search.submitted;
  const [paging, setPaging] = useState({ query: "", limit: PROVIDER_PLUGINS_PAGE_SIZE });
  const limit = paging.query === query ? paging.limit : PROVIDER_PLUGINS_PAGE_SIZE;
  const plugins = useEnvironmentQuery(
    serverEnvironment.providerPlugins({ environmentId, input: { instanceId, query, limit } }),
  );
  // Keep the last list on screen while the next search or page loads.
  const [lastResult, setLastResult] = useState<ProviderPluginsListResult | null>(null);
  if (plugins.data !== null && plugins.data !== lastResult) setLastResult(plugins.data);
  const result = plugins.data ?? lastResult;
  const rows = useRowChanges(plugins);
  const [refreshing, setRefreshing] = useState(false);
  const [addingMarketplace, setAddingMarketplace] = useState(false);

  const install = useAtomCommand(serverEnvironment.installProviderPlugin, { reportFailure: false });
  const uninstall = useAtomCommand(serverEnvironment.uninstallProviderPlugin, {
    reportFailure: false,
  });
  const setEnabled = useAtomCommand(serverEnvironment.setProviderPluginEnabled, {
    reportFailure: false,
  });
  const reload = useAtomCommand(serverEnvironment.refreshProviderPlugins, { reportFailure: false });

  // This machine's whole inventory, read like the peers', so the comparison never depends on the search.
  const inventory = useEnvironmentQuery(
    serverEnvironment.providerPlugins({
      environmentId,
      input: { instanceId, query: "", limit: 1 },
    }),
  );
  const refreshPlugins = () => {
    plugins.refresh();
    inventory.refresh();
  };
  const peerReads = usePeerReads(props.peers, readPeerPlugins);
  const peerPlugins = props.peers.map((peer, index): PeerPlugins => {
    const read = peerReads.reads[index] ?? null;
    return {
      label: peer.label,
      items: read === null ? null : (AsyncResult.getOrElse(read, () => null)?.installed ?? null),
      failed: read?._tag === "Failure",
    };
  });
  const everyInstalled = result === null ? [] : uniquePluginsById(result.installed);
  // Nothing is compared until this machine's whole inventory has been read: an inventory still
  // pending or failed is unknown, not empty, and would call every plugin here "missing".
  const localInstalled = inventory.isSuccess ? (inventory.data?.installed ?? null) : null;
  const comparablePeers = localInstalled === null ? [] : peerPlugins;
  const comparison = comparePlugins(localInstalled ?? [], comparablePeers);
  // The search narrows what is listed, never what is compared: counts and the "Missing here"
  // line cover the plugins the search leaves, as the rows do. A peer-only plugin is listed when
  // any machine's copy matches.
  const peerCopies = peerCopiesByKey(comparablePeers, (plugin) => plugin.id);
  const elsewhere = comparison.onlyElsewhere.filter((entry) =>
    peerCopies.get(entry.key)?.some((copy) => matchesPluginSearch(copy, query)),
  );
  const { differing, identical } = differenceCounts({
    byKey: comparison.byKey,
    localKeys: everyInstalled.map((plugin) => plugin.id),
    elsewhereKeys: elsewhere.map((entry) => entry.key),
  });
  const differencesOnly = differencesOnlyActive({ differing, showIdentical });
  const installed = differencesOnly
    ? everyInstalled.filter((plugin) => comparison.byKey.has(plugin.id))
    : everyInstalled;
  const notCompared = peerPlugins.filter((peer) => peer.failed).map((peer) => peer.label);
  const comparedMachines = comparablePeers.filter((peer) => peer.items !== null).length + 1;
  const localUnreadable = inventory.error !== null && props.peers.length > 0;
  // While this machine is unread nothing has been compared yet; once it has failed there is no
  // comparison left to wait for, and the failure line says so.
  const comparedSoFar =
    localInstalled !== null ? peerReads.settled : localUnreadable ? peerReads.total : 0;
  const marketplaceLabels = new Map(
    (result?.marketplaces ?? []).map((marketplace) => [
      marketplace.name,
      marketplace.displayName ?? marketplace.name,
    ]),
  );
  const marketplaceLabel = (plugin: ProviderPlugin) =>
    marketplaceLabels.get(plugin.marketplace) ?? plugin.marketplace;

  const handleInstall = async (plugin: ProviderPlugin) => {
    const outcome = await rows.change(
      plugin.id,
      () => install({ environmentId, input: { instanceId, pluginId: plugin.id } }),
      refreshPlugins,
    );
    if (outcome._tag !== "Success") {
      reportFailure(
        t("Could not install {plugin}", { plugin: pluginLabel(plugin) }),
        outcome,
        t(FAILURE_FALLBACK),
      );
      return;
    }
    const apps = outcome.value.appsNeedingAuth;
    const connectable = apps.find((app) => app.installUrl !== undefined);
    toastManager.add({
      type: "success",
      title: t("Installed {plugin}", { plugin: pluginLabel(plugin) }),
      description:
        apps.length === 0
          ? t("New {provider} sessions load it.", { provider: providerName })
          : t("Connect {apps} before using it.", {
              apps: apps.map((app) => app.name).join(", "),
            }),
      ...(connectable?.installUrl
        ? {
            timeout: 0,
            actionProps: {
              children: t("Connect {name}", { name: connectable.name }),
              onClick: () => {
                void readLocalApi()
                  ?.shell.openExternal(connectable.installUrl ?? "")
                  .catch(() => undefined);
              },
            },
          }
        : {}),
    });
  };
  const handleUninstall = async (plugin: ProviderPlugin) => {
    const outcome = await rows.change(
      plugin.id,
      () => uninstall({ environmentId, input: { instanceId, pluginId: plugin.id } }),
      refreshPlugins,
    );
    if (outcome._tag !== "Success") {
      reportFailure(
        t("Could not uninstall {plugin}", { plugin: pluginLabel(plugin) }),
        outcome,
        t(FAILURE_FALLBACK),
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: t("Uninstalled {plugin}", { plugin: pluginLabel(plugin) }),
    });
  };
  const handleSetEnabled = async (plugin: ProviderPlugin, enabled: boolean) => {
    const outcome = await rows.change(
      plugin.id,
      () => setEnabled({ environmentId, input: { instanceId, pluginId: plugin.id, enabled } }),
      refreshPlugins,
    );
    if (outcome._tag !== "Success") {
      reportFailure(
        enabled
          ? t("Could not enable {plugin}", { plugin: pluginLabel(plugin) })
          : t("Could not disable {plugin}", { plugin: pluginLabel(plugin) }),
        outcome,
        t(FAILURE_FALLBACK),
      );
    }
  };
  const handleRefresh = async () => {
    setRefreshing(true);
    const outcome = await reload({
      environmentId,
      input: { instanceId, query, limit, refresh: true },
    });
    setRefreshing(false);
    if (outcome._tag === "Success") refreshPlugins();
    else reportFailure(t("Could not refresh plugins"), outcome, t(FAILURE_FALLBACK));
  };

  const installedActions = (plugin: ProviderPlugin) => {
    const busy = rows.isBusy(plugin.id);
    return (
      <>
        {busy ? <Spinner size="sm" tone="muted" /> : null}
        <Switch
          size="sm"
          checked={plugin.enabled}
          disabled={!canManage || busy}
          aria-label={t("Enable {plugin}", { plugin: pluginLabel(plugin) })}
          onCheckedChange={(enabled) => void handleSetEnabled(plugin, enabled)}
        />
        {plugin.removable ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={t("Uninstall {plugin}", { plugin: pluginLabel(plugin) })}
                  disabled={!canManage}
                  aria-disabled={busy}
                  onClick={() => {
                    if (!busy) void handleUninstall(plugin);
                  }}
                >
                  <Trash2Icon />
                </Button>
              }
            />
            <TooltipPopup>{t("Uninstall")}</TooltipPopup>
          </Tooltip>
        ) : (
          <Tooltip>
            <TooltipTrigger render={<Badge size="sm" variant="outline" />}>
              {t("Managed")}
            </TooltipTrigger>
            <TooltipPopup>
              {t("{provider} keeps this plugin installed.", { provider: providerName })}
            </TooltipPopup>
          </Tooltip>
        )}
      </>
    );
  };
  const availableActions = (plugin: ProviderPlugin) => {
    const busy = rows.isBusy(plugin.id);
    return (
      <Button
        size="compact"
        variant="outline"
        disabled={!canManage}
        aria-disabled={busy}
        aria-label={t("Install {plugin}", { plugin: pluginLabel(plugin) })}
        aria-description={[marketplaceLabel(plugin), target.label].filter(Boolean).join(" · ")}
        onClick={() => {
          if (!busy) void handleInstall(plugin);
        }}
      >
        {busy ? <Spinner /> : null}
        {t("Install")}
      </Button>
    );
  };

  const searchLabel = t("Search {provider} plugins", { provider: providerName });
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <InputGroup className="min-w-0 flex-1">
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label={searchLabel}
              placeholder={searchLabel}
              value={search.text}
              onChange={(event) =>
                setSearch({
                  text: event.currentTarget.value,
                  submitted: query,
                  typedAt: Date.now(),
                })
              }
              onKeyDown={(event) =>
                clearSearchOnEscape(event, search.text, () => {
                  setSearch({ text: "", submitted: "", typedAt: null });
                })
              }
            />
          </InputGroup>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon"
                  variant="outline"
                  aria-label={t("Refresh plugins")}
                  aria-disabled={refreshing}
                  onClick={() => {
                    if (!refreshing) void handleRefresh();
                  }}
                >
                  {refreshing ? <Spinner /> : <RefreshCwIcon />}
                </Button>
              }
            />
            <TooltipPopup>{t("Read the marketplaces again")}</TooltipPopup>
          </Tooltip>
          <Button
            variant="outline"
            aria-label={t("Add marketplace")}
            disabled={!canManage}
            onClick={() => setAddingMarketplace(true)}
          >
            <PlusIcon />
            <span className="hidden sm:inline">{t("Add marketplace")}</span>
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">
          {t(
            "Plugins add skills, commands, agents, hooks, and MCP servers to {provider}. New sessions load changes; running ones keep what they started with.",
            { provider: providerName },
          )}
          {canManage ? null : ` ${t("Changing plugins needs permission to manage providers.")}`}
        </p>
      </div>

      {result === null && plugins.error !== null ? (
        <Alert variant="error">
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{plugins.error}</span>
              <Button size="compact" variant="outline" onClick={() => refreshPlugins()}>
                {t("Try again")}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : result === null ? (
        <ProviderListSkeleton label={t("Loading plugins")} />
      ) : (
        <>
          {result.warnings.length > 0 ? (
            <Alert variant="warning">
              <AlertDescription>
                <ul className="flex flex-col gap-1">
                  {result.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
          <section
            aria-labelledby={`plugins-installed-${target.key}`}
            className="flex flex-col gap-2"
          >
            <div className="flex min-h-8 items-center gap-2">
              <h2
                id={`plugins-installed-${target.key}`}
                className="flex items-center gap-2 font-medium text-sm"
              >
                {t("Installed")}
                <span className="text-muted-foreground text-xs tabular-nums">
                  {installed.length === everyInstalled.length
                    ? installed.length
                    : t("{shown} of {total}", {
                        shown: installed.length,
                        total: everyInstalled.length,
                      })}
                </span>
              </h2>
              <PeerProgress settled={comparedSoFar} total={peerReads.total} />
              {comparedMachines > 1 ? (
                <span className="ml-auto">
                  <DifferencesOnlyToggle
                    pressed={differencesOnly}
                    differing={differing}
                    onPressedChange={(pressed) => onShowIdenticalChange(!pressed)}
                  />
                </span>
              ) : null}
            </div>
            {comparedMachines > 1 && differing > 0 ? (
              <IdenticalItemsLine
                hidden={identical}
                machines={comparedMachines}
                differing={differing}
                narrowed={differencesOnly}
                complete={peerReads.settled === peerReads.total}
                onChange={(narrowed) => onShowIdenticalChange(!narrowed)}
              />
            ) : null}
            {installed.length === 0 && !differencesOnly ? (
              <p className="text-muted-foreground text-sm">
                {query
                  ? t("No installed plugins match “{query}”.", { query })
                  : t("No plugins installed yet.")}
              </p>
            ) : installed.length === 0 ? null : (
              <ul className="divide-y rounded-lg border">
                {installed.map((plugin) => (
                  <PluginRow
                    key={plugin.id}
                    plugin={plugin}
                    marketplaceLabel={marketplaceLabel(plugin)}
                    comparison={comparison.byKey.get(plugin.id)}
                    actions={installedActions(plugin)}
                  />
                ))}
              </ul>
            )}
            {elsewhere.length > 0 ? (
              <p className="text-muted-foreground text-xs">
                {t("Missing here: {plugins}", {
                  plugins: elsewhere
                    .map((entry) =>
                      t("{plugin} (on {machines})", {
                        plugin: entry.key,
                        machines: entry.labels.join(", "),
                      }),
                    )
                    .join(", "),
                })}
              </p>
            ) : null}
            {localUnreadable ? (
              <p className="text-muted-foreground text-xs">
                {t("Could not read this machine to compare.")}
              </p>
            ) : null}
            {notCompared.length > 0 ? (
              <p className="text-muted-foreground text-xs">
                {t("Could not read {machines} to compare.", { machines: notCompared.join(", ") })}
              </p>
            ) : null}
          </section>
          <section
            aria-labelledby={`plugins-available-${target.key}`}
            className="flex flex-col gap-2"
          >
            <h2
              id={`plugins-available-${target.key}`}
              className="flex items-center gap-2 font-medium text-sm"
            >
              {t("Available")}
              <span className="text-muted-foreground text-xs tabular-nums">
                {result.availableTotal}
              </span>
              {plugins.isPending ? <Spinner size="sm" tone="muted" /> : null}
            </h2>
            {result.available.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                {query
                  ? t("No plugins to install match “{query}”.", { query })
                  : t(
                      "Every plugin your marketplaces offer is installed. Add a marketplace to find more.",
                    )}
              </p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {result.available.map((plugin) => (
                  <PluginRow
                    key={plugin.id}
                    plugin={plugin}
                    marketplaceLabel={marketplaceLabel(plugin)}
                    actions={availableActions(plugin)}
                  />
                ))}
              </ul>
            )}
            {result.availableTotal > result.available.length ? (
              <Button
                variant="outline"
                className="self-center"
                aria-disabled={plugins.isPending}
                onClick={() => {
                  if (!plugins.isPending)
                    setPaging({ query, limit: limit + PROVIDER_PLUGINS_PAGE_SIZE });
                }}
              >
                {t("Show more")}
              </Button>
            ) : null}
          </section>
        </>
      )}
      <AddMarketplaceDialog
        target={target}
        open={addingMarketplace}
        onOpenChange={setAddingMarketplace}
        onAdded={() => refreshPlugins()}
      />
    </div>
  );
}

/** The Plugins tab; its machine picker renders in `controlsSlot`, the page header's right side. */
export function PluginsPanel(props: { readonly controlsSlot: HTMLElement | null }) {
  const { machines, machine, target, selectMachine, selectTarget, connecting } =
    useProviderTargets("supportsPlugins");
  const [compare, setCompare] = useCompareMachines();
  const [showIdentical, setShowIdentical] = useShowIdentical();
  if (machine === null || target === null) {
    if (connecting) {
      return (
        <ScrollArea className="min-h-0 flex-1">
          <WorkspacePageContainer width="wide">
            <ProviderListSkeleton label={t("Loading plugins")} />
          </WorkspacePageContainer>
        </ScrollArea>
      );
    }
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <BlocksIcon />
          </EmptyMedia>
          <EmptyTitle>{t("No provider installs plugins here")}</EmptyTitle>
          <EmptyDescription>
            {t(
              "Claude, Codex, and Grok install plugins from their marketplaces. Turn one on in Settings to browse and install them here.",
            )}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const others = machines.filter(
    (candidate) => candidate !== machine && !candidate.machine.disconnected,
  );
  return (
    <>
      {props.controlsSlot
        ? createPortal(
            <>
              <MachinePicker machines={machines} machine={machine} onSelect={selectMachine} />
              {others.length > 0 ? (
                <CompareMachinesToggle
                  pressed={compare}
                  onPressedChange={setCompare}
                  hint={t(
                    "Mark plugins another connected machine lacks or has a different version or on/off state of",
                  )}
                />
              ) : null}
            </>,
            props.controlsSlot,
          )
        : null}
      {machine.machine.disconnected ? null : (
        <WorkspacePageContainer
          width="wide"
          className="shrink-0 flex-row flex-wrap items-center gap-2 border-b py-2"
        >
          {machine.targets.length === 1 ? (
            <div className="flex min-w-0 items-center gap-2 font-medium text-sm">
              <ProviderTargetIcon target={target} />
              <span className="wrap-anywhere">{target.label}</span>
            </div>
          ) : (
            <ProviderTargetToggle
              targets={machine.targets}
              target={target}
              onSelect={selectTarget}
            />
          )}
          <ProviderTargetAccounts target={target} />
        </WorkspacePageContainer>
      )}
      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer width="wide" className="pt-4">
          {machine.machine.disconnected ? (
            <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
              {t("{label} is offline. Its plugins show up once it reconnects.", {
                label: machine.machine.label,
              })}
            </p>
          ) : (
            <ProviderPluginsPanel
              key={target.key}
              target={target}
              peers={compare ? peerTargets(target, others) : []}
              showIdentical={showIdentical}
              onShowIdenticalChange={setShowIdentical}
            />
          )}
        </WorkspacePageContainer>
      </ScrollArea>
    </>
  );
}
