import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ChevronRightIcon, ExternalLinkIcon, SearchIcon } from "lucide-react";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import {
  decodeThirdPartyLicenseManifest,
  filterThirdPartyLicenseEntries,
  formatLicenseBundles,
  thirdPartyLicenseEntryKey,
  type ThirdPartyLicenseEntry,
} from "@t3tools/shared/thirdPartyLicenses";

import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { t } from "~/i18n";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

class LicenseManifestLoadError extends Schema.TaggedError<LicenseManifestLoadError>()(
  "LicenseManifestLoadError",
  { message: Schema.String },
) {}

// Not keepAlive: a failed load must not stick for the session, so each visit to the page loads
// the manifest again (a static asset the HTTP cache serves).
const licenseManifestAtom = Atom.make(
  Effect.gen(function* () {
    const response = yield* HttpClient.get(
      `${import.meta.env.BASE_URL.replace(/\/$/, "")}/third-party-licenses.json`,
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new LicenseManifestLoadError({
        message: t("The license manifest request failed with status {status}.", {
          status: String(response.status),
        }),
      });
    }
    const body = yield* response.json;
    return yield* Effect.try({
      try: () => decodeThirdPartyLicenseManifest(body),
      catch: (error) =>
        new LicenseManifestLoadError({
          message:
            error instanceof Error
              ? (thrownErrorMessage(error) ?? error.message)
              : t("The license manifest could not load."),
        }),
    });
  }).pipe(
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(new LicenseManifestLoadError({ message: error.message })),
    }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new LicenseManifestLoadError({
            message: t("The license manifest took too long to load."),
          }),
        ),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
).pipe(Atom.withLabel("settings:open-source-licenses"));

function LicenseNoticeRow({
  entry,
  open,
  onOpenChange,
}: {
  readonly entry: ThirdPartyLicenseEntry;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const slash = entry.name.indexOf("/") + 1;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <article>
        <div className="flex items-center hover:bg-muted/35">
          <CollapsibleTrigger className="group flex min-h-11 min-w-0 flex-1 items-start gap-2 px-3 py-2.5 text-left @lg/notices:min-h-9 @lg/notices:items-center @lg/notices:gap-2.5 @lg/notices:px-4 @lg/notices:py-1.5 pointer-coarse:min-h-11">
            <ChevronRightIcon
              aria-hidden
              className="mt-1 size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90 @lg/notices:mt-0"
            />
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground wrap-anywhere">
              <span className="w-full text-sm font-medium text-foreground @lg/notices:w-auto">
                {slash ? (
                  <>
                    {entry.name.slice(0, slash)}
                    <wbr />
                    {entry.name.slice(slash)}
                  </>
                ) : (
                  entry.name
                )}
              </span>
              {entry.version ? <code>{entry.version}</code> : null}
              <span className="@lg/notices:ms-auto">
                {entry.license} · {formatLicenseBundles(entry.bundles)}
              </span>
            </span>
          </CollapsibleTrigger>
          {entry.sourceUrl ? (
            <Button
              aria-label={t("View project source for {name}", { name: entry.name })}
              className="me-2 shrink-0 @lg/notices:me-4"
              render={<a href={entry.sourceUrl} rel="noreferrer noopener" target="_blank" />}
              size="icon-xs"
              title={t("Project source")}
              variant="ghost-muted"
            >
              <ExternalLinkIcon aria-hidden className="size-3" />
            </Button>
          ) : null}
        </div>
        <CollapsiblePanel>
          {open ? (
            <div className="px-3 pt-1 pb-4 @lg/notices:px-10">
              <pre className="max-w-[76ch] whitespace-pre-wrap wrap-anywhere font-mono text-xs/5 text-foreground/80">
                {entry.noticeText}
              </pre>
            </div>
          ) : null}
        </CollapsiblePanel>
      </article>
    </Collapsible>
  );
}

function LicenseCount({
  filteredCount,
  totalCount,
}: {
  filteredCount: number;
  totalCount: number;
}) {
  return (
    <p className="whitespace-nowrap text-xs font-normal text-muted-foreground tabular-nums">
      {filteredCount === totalCount
        ? t("{count} notices", { count: totalCount })
        : t("{filtered} of {total}", { filtered: filteredCount, total: totalCount })}
    </p>
  );
}

function LicenseHeaderAction({
  query,
  onQueryChange,
  searchOpen,
  onSearchOpenChange,
  filteredCount,
  totalCount,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  searchOpen: boolean;
  onSearchOpenChange: (open: boolean) => void;
  filteredCount: number;
  totalCount: number;
}) {
  if (!searchOpen) {
    return (
      <div className="flex items-center gap-1.5">
        <LicenseCount filteredCount={filteredCount} totalCount={totalCount} />
        <SharedTooltipTrigger
          render={
            <Button
              aria-label={t("Search open-source licenses")}
              onClick={() => onSearchOpenChange(true)}
              size="icon-micro"
              type="button"
              variant="ghost-muted"
            >
              <SearchIcon className="size-3" />
            </Button>
          }
          label={<>{t("Search licenses")}</>}
        />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <div className="hidden sm:block">
        <LicenseCount filteredCount={filteredCount} totalCount={totalCount} />
      </div>
      <InputGroup className="w-36 sm:w-44">
        <InputGroupAddon>
          <SearchIcon aria-hidden className="size-3" />
        </InputGroupAddon>
        <InputGroupInput
          aria-label={t("Search open-source licenses")}
          autoFocus
          onBlur={() => {
            if (query.length === 0) onSearchOpenChange(false);
          }}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            event.preventDefault();
            event.stopPropagation();
            // Unmounting the focused input can move focus to a control whose
            // tooltip would consume the next Escape. Return focus to the workspace.
            event.currentTarget.closest<HTMLElement>("[data-workspace-area]")?.focus();
            onQueryChange("");
            onSearchOpenChange(false);
          }}
          placeholder={t("Search licenses")}
          size="sm"
          type="search"
          value={query}
        />
      </InputGroup>
    </div>
  );
}

function LicenseManifestError({
  message,
  isRetrying,
  onRetry,
}: {
  message: string;
  isRetrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-start gap-3 px-3 py-5 sm:px-4">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium text-foreground">
          {t("Open-source notices are unavailable")}
        </h3>
        <p className="max-w-[70ch] text-pretty text-xs leading-normal text-muted-foreground/80">
          {message}
        </p>
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-disabled={isRetrying}
        onClick={() => {
          if (!isRetrying) onRetry();
        }}
      >
        {t("Try again")}
      </Button>
    </div>
  );
}

export function OpenSourceLicensesPanel() {
  const result = useAtomValue(licenseManifestAtom);
  const retry = useAtomRefresh(licenseManifestAtom);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [openEntryKey, setOpenEntryKey] = useState<string | null>(null);
  const manifest = result._tag === "Success" ? result.value : null;
  const entries = manifest?.entries ?? [];
  const filteredEntries = filterThirdPartyLicenseEntries(entries, query);
  const errorMessage =
    result._tag === "Failure"
      ? Option.match(Cause.findErrorOption(result.cause), {
          onNone: () => t("The license manifest could not load."),
          onSome: (error) => error.message,
        })
      : null;

  return (
    <SettingsPageContainer>
      <SettingsSection
        title={t("Third-party notices")}
        headerAction={
          manifest ? (
            <LicenseHeaderAction
              query={query}
              onQueryChange={setQuery}
              searchOpen={searchOpen}
              onSearchOpenChange={setSearchOpen}
              filteredCount={filteredEntries.length}
              totalCount={entries.length}
            />
          ) : null
        }
      >
        {manifest ? (
          <div className="@container/notices text-base sm:text-sm">
            {filteredEntries.length > 0 ? (
              filteredEntries.map((entry) => {
                const entryKey = thirdPartyLicenseEntryKey(entry);
                return (
                  <LicenseNoticeRow
                    key={entryKey}
                    entry={entry}
                    open={openEntryKey === entryKey}
                    onOpenChange={(open) => setOpenEntryKey(open ? entryKey : null)}
                  />
                );
              })
            ) : (
              <p className="px-3 py-8 text-center text-sm/6 text-muted-foreground sm:px-4">
                {t("No licenses match that search.")}
              </p>
            )}
          </div>
        ) : errorMessage !== null ? (
          <LicenseManifestError
            message={errorMessage}
            isRetrying={result.waiting}
            onRetry={retry}
          />
        ) : (
          <p className="px-3 py-5 text-sm/6 text-muted-foreground sm:px-4">
            {t("Loading open-source notices…")}
          </p>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
