import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { clearSearchOnEscape } from "~/lib/clearSearchOnEscape";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  EllipsisIcon,
  LinkIcon,
  ListFilterIcon,
  MessageSquareIcon,
  SearchIcon,
  ShapesIcon,
  Trash2Icon,
} from "lucide-react";
import { useId, useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { isElectron } from "../../env";
import { useProviderEntryByEnvironmentAndInstanceId } from "../../hooks/useEnvironmentProviderEntries";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { RelativeTime } from "../RelativeTime";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Menu,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { type Artifact, artifactKey, useArtifacts } from "./artifactsState";
import { useArtifactActions } from "./useArtifactActions";

import { t } from "~/i18n";
export interface ArtifactSelection {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}

type ArtifactSort = "newest" | "oldest" | "name";
const ALL_PROJECTS = "all";

const projectKey = (artifact: Pick<Artifact, "environmentId" | "projectId">) =>
  `${artifact.environmentId}:${artifact.projectId}`;

function sortArtifacts(artifacts: ReadonlyArray<Artifact>, sort: ArtifactSort) {
  // The list arrives newest first, so only the other orders need a resort.
  if (sort === "newest") return artifacts;
  return artifacts.toSorted((left, right) =>
    sort === "oldest"
      ? left.publishedAt.localeCompare(right.publishedAt) ||
        artifactKey(left).localeCompare(artifactKey(right))
      : left.title.localeCompare(right.title, undefined, { sensitivity: "base" }) ||
        artifactKey(left).localeCompare(artifactKey(right)),
  );
}

function matchesQuery(artifact: Artifact, query: string) {
  if (query === "") return true;
  return [artifact.title, artifact.threadTitle, artifact.projectTitle ?? ""].some((text) =>
    text.toLocaleLowerCase().includes(query),
  );
}

function ArtifactMeta(props: {
  readonly artifact: Artifact;
  readonly environmentLabel: string | undefined;
}) {
  const { artifact } = props;
  return (
    <span className="min-w-0 truncate">
      {[artifact.threadTitle, artifact.projectTitle, props.environmentLabel]
        .filter((part) => part)
        .join(" · ")}
    </span>
  );
}

function ArtifactRow(props: {
  readonly artifact: Artifact;
  readonly provider: ProviderInstanceEntry | undefined;
  readonly selected: boolean;
  readonly environmentLabel: string | undefined;
  readonly onSelect: () => void;
  readonly onCopyLink: () => void;
  readonly onDelete: () => void;
}) {
  const { artifact, provider } = props;
  return (
    <li className="group/artifact relative">
      <button
        type="button"
        aria-current={props.selected ? "true" : undefined}
        onClick={props.onSelect}
        className={cn(
          "flex w-full min-w-0 items-start gap-2.5 rounded-md px-2.5 py-2 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          props.selected && "bg-accent",
        )}
      >
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
          {provider ? (
            <ProviderInstanceIcon
              driverKind={provider.driverKind}
              displayName={provider.displayName}
              accentColor={provider.accentColor}
              acpRegistryIconUrl={provider.acpRegistryIconUrl}
              size="compact"
              iconClassName="opacity-70"
            />
          ) : (
            <ShapesIcon aria-hidden className="size-3.5 text-muted-foreground" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-medium text-sm">{artifact.title}</span>
            <span className="shrink-0 text-muted-foreground text-xs pointer-coarse:invisible group-focus-within/artifact:invisible group-hover/artifact:invisible group-has-[[data-popup-open]]/artifact:invisible">
              <RelativeTime timestamp={artifact.publishedAt} />
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            <ArtifactMeta artifact={artifact} environmentLabel={props.environmentLabel} />
            {artifact.versions > 1 ? (
              <Badge size="sm" variant="secondary" className="shrink-0">
                v{artifact.versions}
              </Badge>
            ) : null}
          </span>
        </span>
      </button>
      <span className="absolute top-1.5 right-1.5 opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/artifact:opacity-100 has-[[data-popup-open]]:opacity-100">
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t("Actions for {title}", { title: artifact.title })}
              />
            }
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={props.onCopyLink}>
              <LinkIcon />
              {t("Copy link")}
            </MenuItem>
            <MenuItem variant="destructive" onClick={props.onDelete}>
              <Trash2Icon />
              {t("Delete…")}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </span>
    </li>
  );
}

function ArtifactPreview(props: {
  readonly artifact: Artifact;
  readonly environmentLabel: string | undefined;
  readonly onBack: (() => void) | undefined;
  readonly onCopyLink: () => void;
  readonly onDelete: () => void;
}) {
  const { artifact } = props;
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(artifact.environmentId, artifact.threadId);
  return (
    <section aria-label={artifact.title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 items-center gap-2 border-b px-4 py-2.5">
        {props.onBack ? (
          <Button
            aria-label={t("Back to artifacts")}
            size="icon-sm"
            variant="ghost"
            onClick={props.onBack}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="truncate font-medium text-sm">{artifact.title}</h2>
          <p className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
            <ArtifactMeta artifact={artifact} environmentLabel={props.environmentLabel} />
            <span aria-hidden>·</span>
            <span className="shrink-0">
              <RelativeTime timestamp={artifact.publishedAt} />
            </span>
            {artifact.archived ? <span className="shrink-0">{t("· Archived thread")}</span> : null}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={props.onCopyLink}>
          <LinkIcon />
          {t("Copy link")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            })
          }
        >
          <MessageSquareIcon />
          {t("Open thread")}
        </Button>
        <Button size="sm" variant="destructive-outline" onClick={props.onDelete}>
          <Trash2Icon />
          {t("Delete")}
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="p-4">
          <HtmlRenderFrame
            key={artifactKey(artifact)}
            environmentId={artifact.environmentId}
            htmlRender={artifact}
            threadRef={threadRef}
          />
        </div>
      </ScrollArea>
    </section>
  );
}

function UnlistedArtifact(props: {
  readonly selection: ArtifactSelection;
  readonly connected: boolean;
  readonly waitingForList: boolean;
  readonly truncated: boolean;
  readonly onBack: () => void;
}) {
  const { selection, connected, waitingForList, truncated, onBack } = props;
  const url = useLongLivedAssetUrl(connected && !waitingForList ? selection.environmentId : null, {
    _tag: "attachment",
    attachmentId: selection.attachmentId,
    fileName: "artifact.html",
    mimeType: "text/html",
    disposition: "inline",
  });
  const loading = connected && (waitingForList || url._tag === "Loading");
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
      <p role="status" className="text-sm text-muted-foreground">
        {loading
          ? t("Loading artifacts...")
          : url._tag !== "Success"
            ? t("Page unavailable")
            : truncated
              ? t("This artifact is outside the latest pages.")
              : t("This artifact isn't in the gallery.")}
      </p>
      {url._tag === "Success" && !loading && connected ? (
        <Button
          render={<a href={url.url} target="_blank" rel="noreferrer" />}
          variant="outline"
          size="sm"
        >
          {t("Open artifact")}
        </Button>
      ) : null}
      <Button variant="ghost" size="sm" onClick={onBack}>
        {t("Back to artifacts")}
      </Button>
    </div>
  );
}

interface ArtifactGroup {
  title: string;
  readonly artifacts: Artifact[];
}

function qualifyDuplicateTitles(
  groups: ReadonlyArray<ArtifactGroup>,
  qualifier: (artifact: Artifact) => string | undefined,
) {
  const counts = new Map<string, number>();
  for (const { title } of groups) counts.set(title, (counts.get(title) ?? 0) + 1);
  for (const group of groups) {
    if (counts.get(group.title) === 1) continue;
    const suffix = qualifier(group.artifacts[0]!);
    if (suffix) group.title = `${group.title} · ${suffix}`;
  }
}

function ArtifactListSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-3 p-3">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="flex flex-col gap-1.5 px-2.5">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}

export function ArtifactsPage(props: {
  readonly selection: ArtifactSelection | null;
  readonly onSelectionChange: (selection: ArtifactSelection | null) => void;
}) {
  const environmentIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const {
    artifacts,
    failedEnvironmentIds,
    loadingEnvironmentIds,
    truncatedEnvironmentIds,
    isLoading,
    truncated,
    refresh,
  } = useArtifacts(environmentIds);
  // Agents publish while the page is open, so returning to it reads the list again.
  useLiveRefresh(refresh, { key: "artifacts", enabled: environmentIds.length > 0 });
  const { copyLink, deleteArtifact } = useArtifactActions({
    refresh,
    onDeleted: (deleted) => {
      if (
        props.selection?.environmentId === deleted.environmentId &&
        props.selection.attachmentId === deleted.attachmentId
      )
        props.onSelectionChange(null);
    },
  });
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ArtifactSort>("newest");
  const [project, setProject] = useState(ALL_PROJECTS);
  const listRef = useRef<HTMLUListElement>(null);
  const headingPrefix = useId();
  const narrow = useMediaQuery("max-lg");
  const providerEntries = useProviderEntryByEnvironmentAndInstanceId();
  const foldedQuery = query.trim().toLocaleLowerCase();
  const projects = new Map<string, string>();
  for (const artifact of artifacts)
    projects.set(projectKey(artifact), artifact.projectTitle || t("Untitled project"));
  // A project whose pages all went away would otherwise leave the list empty with no way out.
  const activeProject = projects.has(project) ? project : ALL_PROJECTS;
  const shown = sortArtifacts(
    artifacts.filter(
      (artifact) =>
        (activeProject === ALL_PROJECTS || projectKey(artifact) === activeProject) &&
        matchesQuery(artifact, foldedQuery),
    ),
    sort,
  );
  const byThread = new Map<string, ArtifactGroup>();
  for (const artifact of shown) {
    const key = scopedThreadKey(scopeThreadRef(artifact.environmentId, artifact.threadId));
    const group = byThread.get(key);
    if (group) group.artifacts.push(artifact);
    else
      byThread.set(key, {
        title: artifact.threadTitle.trim() || t("Untitled thread"),
        artifacts: [artifact],
      });
  }
  const filtersActive = sort !== "newest" || activeProject !== ALL_PROJECTS;
  const labelFor = (environmentId: EnvironmentId) => {
    if (environmentIds.length < 2) return undefined;
    const environment = environments.find((candidate) => candidate.environmentId === environmentId);
    return environment ? settingsScopeEnvironmentLabel(environment, environments) : undefined;
  };
  const groups = [...byThread.values()];
  qualifyDuplicateTitles(
    groups,
    (artifact) => artifact.projectTitle?.trim() || t("Untitled project"),
  );
  qualifyDuplicateTitles(groups, (artifact) => labelFor(artifact.environmentId));
  qualifyDuplicateTitles(groups, (artifact) => artifact.threadId.slice(0, 8));
  qualifyDuplicateTitles(groups, (artifact) =>
    scopedThreadKey(scopeThreadRef(artifact.environmentId, artifact.threadId)),
  );

  const selection = props.selection;
  const picked =
    selection === null
      ? undefined
      : artifacts.find(
          (artifact) =>
            artifact.environmentId === selection.environmentId &&
            artifact.attachmentId === selection.attachmentId,
        );
  const selected = selection === null && !narrow ? shown[0] : picked;
  const unlisted =
    selection !== null && picked === undefined ? (
      <UnlistedArtifact
        selection={selection}
        connected={environmentIds.includes(selection.environmentId)}
        waitingForList={loadingEnvironmentIds.includes(selection.environmentId)}
        truncated={truncatedEnvironmentIds.includes(selection.environmentId)}
        onBack={() => props.onSelectionChange(null)}
      />
    ) : null;
  const failedLabels = failedEnvironmentIds.map(
    (environmentId) => labelFor(environmentId) ?? t("this machine"),
  );

  const list = (
    <div
      className={cn("flex min-h-0 flex-col", narrow ? "flex-1" : "w-80 shrink-0 border-r xl:w-96")}
    >
      <div className="flex items-center gap-2 p-3 pb-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={t("Search artifacts")}
            placeholder={t("Search artifacts")}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                listRef.current?.querySelector<HTMLElement>("button")?.focus();
                return;
              }
              clearSearchOnEscape(event, query, () => {
                setQuery("");
              });
            }}
          />
        </InputGroup>
        <Menu>
          <MenuTrigger
            render={<Button size="icon" variant="outline" aria-label={t("Filter and sort")} />}
          >
            <ListFilterIcon aria-hidden />
            {filtersActive ? (
              <span
                aria-hidden
                className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
              />
            ) : null}
          </MenuTrigger>
          <MenuPopup align="end" className="w-60">
            {projects.size > 1 ? (
              <>
                <MenuRadioGroup value={activeProject} onValueChange={setProject}>
                  <MenuGroupLabel>{t("Project")}</MenuGroupLabel>
                  <MenuRadioItem value={ALL_PROJECTS}>{t("All projects")}</MenuRadioItem>
                  {[...projects].map(([key, title]) => (
                    <MenuRadioItem key={key} value={key}>
                      {title}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
                <MenuSeparator />
              </>
            ) : null}
            <MenuRadioGroup value={sort} onValueChange={(next) => setSort(next as ArtifactSort)}>
              <MenuGroupLabel>{t("Sort by")}</MenuGroupLabel>
              <MenuRadioItem value="newest">{t("Newest")}</MenuRadioItem>
              <MenuRadioItem value="oldest">{t("Oldest")}</MenuRadioItem>
              <MenuRadioItem value="name">{t("Name")}</MenuRadioItem>
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </div>
      {failedLabels.length > 0 ? (
        <Alert variant="error" role="status" className="mx-3 mb-2 w-auto">
          <AlertDescription>
            {t("Couldn't load artifacts from {labels}.", { labels: failedLabels.join(", ") })}
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={refresh}>
              {t("Retry")}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      <ScrollArea className="min-h-0 flex-1">
        {artifacts.length === 0 && isLoading ? (
          <ArtifactListSkeleton />
        ) : shown.length === 0 && artifacts.length > 0 ? (
          <p className="px-5 py-6 text-muted-foreground text-sm">
            {foldedQuery === ""
              ? t("No artifacts in this project.")
              : t("No artifacts match “{query}”.", { query })}
          </p>
        ) : (
          <ul
            ref={listRef}
            aria-label={t("Artifacts")}
            className="flex flex-col gap-0.5 px-1.5 pb-3"
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              const buttons = [
                ...event.currentTarget.querySelectorAll<HTMLElement>(
                  ":scope > li > ul > li > button",
                ),
              ];
              const index = buttons.indexOf(document.activeElement as HTMLElement);
              if (index < 0) return;
              event.preventDefault();
              buttons[event.key === "ArrowDown" ? index + 1 : index - 1]?.focus();
            }}
          >
            {[...byThread].map(([key, group], index) => (
              <li key={key}>
                <h2
                  id={`${headingPrefix}-${index}`}
                  className="px-2.5 pt-3 pb-1 text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]"
                >
                  {group.title}
                </h2>
                <ul aria-labelledby={`${headingPrefix}-${index}`} className="flex flex-col gap-0.5">
                  {group.artifacts.map((artifact) => (
                    <ArtifactRow
                      key={artifactKey(artifact)}
                      artifact={artifact}
                      provider={
                        artifact.providerInstanceId === null
                          ? undefined
                          : providerEntries.get(
                              `${artifact.environmentId}:${artifact.providerInstanceId}`,
                            )
                      }
                      selected={
                        selected !== undefined && artifactKey(selected) === artifactKey(artifact)
                      }
                      environmentLabel={labelFor(artifact.environmentId)}
                      onCopyLink={() => void copyLink(artifact)}
                      onDelete={() => void deleteArtifact(artifact)}
                      onSelect={() =>
                        props.onSelectionChange({
                          environmentId: artifact.environmentId,
                          attachmentId: artifact.attachmentId,
                        })
                      }
                    />
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {truncated ? (
          <p className="px-5 pb-4 text-muted-foreground text-xs">
            {t("Showing the newest {count} pages.", { count: artifacts.length })}
          </p>
        ) : null}
      </ScrollArea>
    </div>
  );

  const empty =
    selection === null && artifacts.length === 0 && !isLoading && failedLabels.length === 0;

  return (
    <SidebarInset
      {...workspaceAreaProps("artifacts", 1, t("Artifacts"))}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={t("Artifacts breadcrumb")} className="min-w-0 flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1>{t("Artifacts")}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("Refresh artifacts")}
                  aria-busy={isLoading}
                  disabled={isLoading || environmentIds.length === 0}
                  onClick={refresh}
                />
              }
            >
              <RefreshIcon size="md" refreshing={isLoading} />
            </TooltipTrigger>
            <TooltipPopup side="bottom">{t("Refresh")}</TooltipPopup>
          </Tooltip>
        </WorkspacePageHeader>
        {empty ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ShapesIcon />
              </EmptyMedia>
              <EmptyTitle>{t("No artifacts yet")}</EmptyTitle>
              <EmptyDescription>
                {t(
                  "Ask an agent for a chart, diagram, or mockup. Each page it publishes shows up here with a link back to its thread.",
                )}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : narrow && unlisted !== null ? (
          unlisted
        ) : narrow && selected !== undefined ? (
          <ArtifactPreview
            artifact={selected}
            environmentLabel={labelFor(selected.environmentId)}
            onBack={() => props.onSelectionChange(null)}
            onCopyLink={() => void copyLink(selected)}
            onDelete={() => void deleteArtifact(selected)}
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            {list}
            {narrow ? null : selected !== undefined ? (
              <ArtifactPreview
                artifact={selected}
                environmentLabel={labelFor(selected.environmentId)}
                onBack={undefined}
                onCopyLink={() => void copyLink(selected)}
                onDelete={() => void deleteArtifact(selected)}
              />
            ) : (
              (unlisted ?? (
                <div className="flex flex-1 items-center justify-center text-muted-foreground text-sm">
                  {isLoading || artifacts.length === 0
                    ? null
                    : t("Select an artifact to preview it.")}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
