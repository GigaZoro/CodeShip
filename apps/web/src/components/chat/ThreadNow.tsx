import { t } from "~/i18n";
import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";
import { cn } from "~/lib/utils";
import { NoticeText } from "./ComposerBannerStack";

/** A line of thread state for the end of the timeline. */
export interface ThreadNowItem {
  readonly id: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  /** One row per item under the line, each with its own actions. */
  readonly rows?: ReactNode;
}

// Inline actions keep their text size but get a finger-sized hit area on touch.
const inlineButtonHitArea =
  "pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5";

/** Matches ThreadStatusLine, so every line at the end of the timeline reads as one family. */
const lineClassName = cn(
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
  inlineButtonHitArea,
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
);

// Indented past the line's icon so each row reads as part of it. On touch, the space between rows,
// and between the line and the first row, is both hit-area insets, so stacked targets never overlap.
const rowsClassName = cn(
  "mx-auto -mt-1 pointer-coarse:mt-5 flex w-full min-w-0 max-w-(--chat-content-max-width) flex-col gap-1.5 pointer-coarse:gap-7 ps-6 pe-1 pb-2 text-xs text-muted-foreground",
  inlineButtonHitArea,
);

/** One line of thread state at the end of the timeline: icon, title, detail, then actions. */
function ThreadNowLine({
  item,
  announce = false,
}: {
  readonly item: ThreadNowItem;
  /** Announces the line when it appears; only for something that needs the user. */
  readonly announce?: boolean;
}) {
  return (
    <>
      <div
        role={announce ? "alert" : undefined}
        className={cn(lineClassName, "items-baseline")}
        data-thread-now-line="true"
      >
        <span
          aria-hidden
          className="flex size-3.5 shrink-0 self-center items-center justify-center"
        >
          {item.icon}
        </span>
        {/* Title and detail read as one line that gives way before the actions, so Stop stays
          reachable; when it is cut, its details button shows all of it. */}
        <NoticeText
          detailsLabel={
            typeof item.title === "string"
              ? t("Show details: {title}", { title: item.title })
              : t("Show details")
          }
          className="min-w-0 truncate"
        >
          {item.title}
          {item.description ? (
            <>
              {" "}
              <span className="ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80">
                {item.description}
              </span>
            </>
          ) : null}
        </NoticeText>
        {item.actions ? (
          <span className="ms-1.5 flex shrink-0 items-baseline gap-2.5">{item.actions}</span>
        ) : null}
      </div>
      {item.rows ? <ul className={rowsClassName}>{item.rows}</ul> : null}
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
      <div
        className={cn(
          lineClassName,
          "pointer-events-none absolute inset-x-0 -top-0.5 pb-0 [&_svg]:size-3",
        )}
        role={phase === "failed" ? "alert" : "status"}
        data-composer-sync-status={phase}
      >
        {phase === "failed" ? <CircleAlertIcon aria-hidden /> : <RefreshCwIcon aria-hidden />}
        <span className="truncate">{threadSyncLabel(phase, t)}</span>
      </div>
    </div>
  );
}

/**
 * What the thread is doing now, at the end of the timeline: what needs you, background work,
 * then the goal.
 */
export function ThreadNow({
  attention,
  work,
  undeliveredWork = null,
  goal,
}: {
  /** Something that needs you elsewhere, such as a subagent's question. */
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  /** Finished delegated tasks or commands waiting for delivery back to this thread. */
  readonly undeliveredWork?: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {attention ? <ThreadNowLine item={attention} announce /> : null}
      {work ? <ThreadNowLine item={work} /> : null}
      {undeliveredWork ? <ThreadNowLine item={undeliveredWork} /> : null}
      {goal ? <ThreadNowLine item={goal} /> : null}
    </>
  );
}
