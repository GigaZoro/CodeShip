import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { ExternalLinkIcon } from "lucide-react";

import {
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
} from "../desktopUpdate.logic";
import { useClientSettings } from "../../hooks/useSettings";
import { formatReleaseTimestamp, formatRelativeTimeLabel } from "../../timestampFormat";
import { openDesktopUpdateReleaseNotes } from "../desktopUpdate.toast";

import { t, tn } from "~/i18n";
type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

function keyReleaseNoteItems(items: ReadonlyArray<string>) {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const occurrence = occurrences.get(item) ?? 0;
    occurrences.set(item, occurrence + 1);
    return { item, key: JSON.stringify([item, occurrence]) };
  });
}

/** The absolute time leads; a relative age beside it only for an exact instant, since a build day has no time. */
function ReleaseHeading({
  releaseNote,
  timestampFormat,
}: {
  readonly releaseNote: DesktopUpdateState["releaseNotes"][number];
  readonly timestampFormat: TimestampFormat;
}) {
  const { releasedAt, version } = releaseNote;
  const time = releasedAt ? formatReleaseTimestamp(releasedAt, timestampFormat) : "";
  const age = releasedAt?.includes("T") ? formatRelativeTimeLabel(releasedAt) : "";
  return (
    <h3 className="mb-1.5 text-xs leading-4 font-semibold text-foreground">
      {releasedAt && time ? (
        <>
          {version} · <time dateTime={releasedAt}>{time}</time>
          {age ? <span className="font-normal text-muted-foreground"> · {age}</span> : null}
        </>
      ) : (
        version
      )}
    </h3>
  );
}

function ReleaseLink({
  children,
  releaseUrl,
  shell,
}: {
  readonly children: string;
  readonly releaseUrl: string;
  readonly shell: DesktopUpdateShell | undefined;
}) {
  return (
    <a
      className="mt-1 inline-flex items-center gap-1 rounded-sm text-xs leading-5 text-muted-foreground underline-offset-2 outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      href={releaseUrl}
      onClick={(event) => {
        event.preventDefault();
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
    >
      {children}
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0" strokeWidth={2} />
    </a>
  );
}

export function SidebarUpdateReleaseNotes({
  shell,
  state,
  tooltip,
}: {
  readonly shell: DesktopUpdateShell | undefined;
  readonly state: DesktopUpdateState;
  readonly tooltip: string;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (state.releaseNotes.length === 0) {
    return <>{tooltip}</>;
  }
  // Every group names its own version and time; the header repeats a version only when no group does.
  const offeredVersionListed = state.releaseNotes.some(
    (releaseNote) => releaseNote.version === state.availableVersion,
  );

  return (
    <div className="flex max-h-[calc(var(--available-height)-0.5rem)] min-h-0 w-fit max-w-[min(24rem,calc(100vw-2rem))] flex-col text-left text-pretty">
      <div className="shrink-0 px-1">
        {state.status === "available" ? (
          <div>
            <div className="whitespace-nowrap text-sm leading-5 font-medium">
              {t("Update ready to download")}
            </div>
            {state.availableVersion && !offeredVersionListed ? (
              <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
                {state.availableVersion}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-sm leading-5 font-medium">{tooltip}</div>
        )}
      </div>
      <div className="min-h-0 max-h-[min(28rem,calc(100vh-6rem))] overflow-y-auto px-1 pt-3 pb-1">
        {state.releaseNotes.map((releaseNote, index) => {
          const releaseUrl = getDesktopUpdateReleaseUrl(releaseNote.version);
          const omittedItemCount = Math.max(
            0,
            releaseNote.totalItems - releaseNote.items.length - (releaseNote.intro ? 1 : 0),
          );
          const linkLabel =
            releaseNote.stats ??
            (omittedItemCount === 0
              ? t("View release on GitHub")
              : tn(
                  omittedItemCount,
                  "{count} more change on GitHub",
                  "{count} more changes on GitHub",
                ));

          return (
            <section className={index > 0 ? "mt-4" : undefined} key={releaseNote.version}>
              <ReleaseHeading releaseNote={releaseNote} timestampFormat={timestampFormat} />
              {releaseNote.intro ? (
                <p className="mb-1.5 break-words text-xs leading-5 text-popover-foreground">
                  {releaseNote.intro}
                </p>
              ) : null}
              {releaseNote.items.length > 0 ? (
                <ul className="space-y-1.5 pl-4 text-xs leading-5 text-popover-foreground/90">
                  {keyReleaseNoteItems(releaseNote.items).map(({ item, key }) => {
                    const highlight = /^\*\*([^*]+)\*\* (.+)$/.exec(item);
                    return (
                      <li className="list-disc break-words" key={key}>
                        {highlight ? (
                          <>
                            <strong>{highlight[1]}</strong> {highlight[2]}
                          </>
                        ) : (
                          item
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {releaseNote.footer && (
                <p className="mt-2 text-xs leading-5 font-semibold">{releaseNote.footer}</p>
              )}
              {releaseUrl && (
                <ReleaseLink releaseUrl={releaseUrl} shell={shell}>
                  {linkLabel}
                </ReleaseLink>
              )}
            </section>
          );
        })}
        {state.omittedReleaseCount > 0 ? (
          <div className="mt-3">
            <ReleaseLink releaseUrl={getDesktopUpdateReleaseHistoryUrl()} shell={shell}>
              {tn(
                state.omittedReleaseCount,
                "{count} older release on GitHub",
                "{count} older releases on GitHub",
              )}
            </ReleaseLink>
          </div>
        ) : null}
      </div>
    </div>
  );
}
