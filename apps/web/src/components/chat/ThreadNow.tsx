import { t } from "~/i18n";
import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";
import { NoticeText } from "./ComposerBannerStack";
import { InlineStatusRow } from "./InlineStatusRow";

export interface ThreadNowItem {
  readonly id: string;
  readonly key?: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly meta?: ReactNode;
  readonly announce?: string;
  readonly actions?: ReactNode;
  readonly rows?: ReactNode;
}

function ThreadNowLine({
  item,
  attention = false,
}: {
  readonly item: ThreadNowItem;
  readonly attention?: boolean;
}) {
  const label = (
    <>
      {item.title}
      {item.description ? <span className="ms-1.5">{item.description}</span> : null}
    </>
  );
  return (
    <>
      <InlineStatusRow
        icon={item.icon}
        className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none"
        data-thread-now-line="true"
      >
        {attention ? (
          <NoticeText
            detailsLabel={
              typeof item.title === "string"
                ? t("Show details: {title}", { title: item.title })
                : t("Show details")
            }
            triggerSize="icon-tiny"
            className="min-w-0 truncate"
          >
            {label}
          </NoticeText>
        ) : (
          <span className="min-w-0 truncate">{label}</span>
        )}
        {item.meta ? (
          <span className="flex min-w-0 shrink-0 items-center gap-2 tabular-nums @max-[18rem]/now-line:sr-only">
            {item.meta}
          </span>
        ) : null}
        {item.actions ? (
          <span className="flex shrink-0 items-center gap-2 @min-[24rem]/now-line:gap-3">
            {item.actions}
          </span>
        ) : null}
      </InlineStatusRow>
      {item.rows ? (
        <ul className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) flex-col gap-1.5 ps-6 pe-1 pb-2 text-xs text-muted-foreground [&_button]:min-h-6 [&_button]:min-w-6 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
          {item.rows}
        </ul>
      ) : null}
    </>
  );
}

/**
 * The sync status while messages load. It comes and goes by itself, so it overlays the gap above
 * the composer: taking space would move the rows and buttons under the pointer.
 */
export function ThreadSyncLine({ phase }: { readonly phase: ThreadSyncPhase }) {
  return (
    <div className="relative">
      <InlineStatusRow
        icon={phase === "failed" ? <CircleAlertIcon /> : <RefreshCwIcon />}
        className="pointer-events-none absolute inset-x-0 -top-0.5 pb-0 [&_svg]:size-3"
        role={phase === "failed" ? "alert" : "status"}
        data-composer-sync-status={phase}
      >
        <span className="truncate">{threadSyncLabel(phase, t)}</span>
      </InlineStatusRow>
    </div>
  );
}

export function ThreadNow({
  attention,
  work,
  undeliveredWork = null,
  goal,
}: {
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  /** Finished delegated tasks or commands waiting for delivery back to this thread. */
  readonly undeliveredWork?: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {/* Attention can already be there when the thread opens. A status region that mounts with its
          text stays silent; an alert is read out. */}
      <span className="sr-only" role="alert" aria-atomic="true">
        {attention?.announce ?? (typeof attention?.title === "string" ? attention.title : null)}
      </span>
      <span className="sr-only" role="status" aria-atomic="true">
        {work?.announce}
      </span>
      <span className="sr-only" role="status" aria-atomic="true">
        {goal?.announce}
      </span>
      {attention ? (
        <ThreadNowLine key={attention.key ?? attention.id} item={attention} attention />
      ) : null}
      {work ? <ThreadNowLine key={work.key ?? work.id} item={work} /> : null}
      {undeliveredWork ? (
        <ThreadNowLine key={undeliveredWork.key ?? undeliveredWork.id} item={undeliveredWork} />
      ) : null}
      {goal ? <ThreadNowLine key={goal.key ?? goal.id} item={goal} /> : null}
    </>
  );
}
