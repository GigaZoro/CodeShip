import type { DetectedManualStepEntry } from "@t3tools/client-runtime/state/manualSteps";
import type { WhileAwaySummary } from "@t3tools/client-runtime/state/needs-you-triage";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { CircleCheckIcon, ChevronRightIcon, RotateCcwIcon } from "lucide-react";
import {
  use,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { observeResize } from "../../lib/observeResize";
import { attachTriageTree } from "../../lib/sidebarTree";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { t, tn } from "~/i18n";
import { cn } from "~/lib/utils";
import { OWNS_LETTER_KEYS_ATTRIBUTE } from "../chat/composerFocusRedirect";
import { InlineButton } from "../ui/button";
import { Kbd } from "../ui/kbd";
import {
  FINISHED_NOT_SEEN_ROW_ID,
  handleTriageKeyDown,
  NEEDS_YOU_LATER_ROW_ID,
} from "./NeedsYouBoxRow";
import { SidebarNeedsYouHeader } from "./SidebarListMarkers";
import {
  NEEDS_YOU_FLOOR_VARIABLE,
  NeedsYouFloatingContext,
  needsYouBadgeCount,
} from "./needsYouColumn";
import {
  AutomationRepairRows,
  SidebarNeedsYouSystemGroup,
  type AutomationRepairGroup,
  type SystemBlockerSelection,
} from "./SidebarNeedsYouSystemGroup";

const GROUP_DIVIDER_CLASS = "mt-1 border-t border-border/60 pt-1";
const REST_FLOOR_VARIABLE = "--needs-you-rest-floor";

/** Product of ancestor CSS vertical scales (such as a popover's scale-98 entrance transition). */
function verticalScaleOf(element: HTMLElement): number {
  let scale = 1;
  for (let node: HTMLElement | null = element; node !== null; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.scale && style.scale !== "none") {
      const parts = style.scale.trim().split(/\s+/);
      const y = Number.parseFloat(parts[1] ?? parts[0] ?? "1");
      if (Number.isFinite(y) && y > 0) scale *= y;
    }
    if (style.transform && style.transform !== "none") {
      const matrix = new DOMMatrixReadOnly(style.transform);
      const y = Math.hypot(matrix.c, matrix.d);
      if (Number.isFinite(y) && y > 0) scale *= y;
    }
  }
  return scale;
}

/**
 * Holds the box's two lists at their floors and tells the host what the box needs at them, so its
 * cap gives way before the box would scroll. The rest's floor is its heading and first action as
 * drawn: rows wrap with the width and the language.
 */
function holdFloors(wrapper: HTMLElement) {
  const host = wrapper.parentElement;
  const section = wrapper.querySelector("section");
  const rest = wrapper.querySelector<HTMLElement>("[data-needs-you-rest]");
  const restContent = rest?.firstElementChild;
  if (!host || !section || !rest || !restContent) return () => {};
  const update = () => {
    const scaleY = verticalScaleOf(section);
    const lead = [...rest.querySelectorAll("[data-needs-you-lead]")].find(
      (element) => element.getClientRects().length > 0,
    );
    if (lead === undefined) rest.style.removeProperty(REST_FLOOR_VARIABLE);
    else {
      const bottom =
        (lead.getBoundingClientRect().bottom - rest.getBoundingClientRect().top) / scaleY;
      rest.style.setProperty(REST_FLOOR_VARIABLE, `${bottom + rest.scrollTop}px`);
    }
    // The box as drawn, less what each list stands above its floor, plus what it scrolls.
    const slack = [...section.querySelectorAll<HTMLElement>("[data-needs-you-list]")]
      .filter((list) => list.getClientRects().length > 0)
      .reduce(
        (sum, list) =>
          sum +
          list.getBoundingClientRect().height / scaleY -
          (Number.parseFloat(getComputedStyle(list).minHeight) || 0),
        0,
      );
    const floor =
      host.getBoundingClientRect().height / scaleY -
      slack +
      section.scrollHeight -
      section.clientHeight;
    host.style.setProperty(NEEDS_YOU_FLOOR_VARIABLE, `${Math.ceil(floor)}px`);
  };
  update();
  // A floor moves the box's scrollbars, which resize what is watched here. Written from inside the
  // observer, that resize lands in the same frame, which the browser reports as a loop.
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  };
  // A `display: contents` box never resizes, so what it holds is watched instead.
  const parts = [...section.children].flatMap((part) =>
    getComputedStyle(part).display === "contents" ? [...part.children] : [part],
  );
  const stopResizes = observeResize([...parts, restContent], schedule);
  // A taller row that takes the first row's place moves the floor without resizing anything.
  const changes = new MutationObserver(schedule);
  changes.observe(section, { childList: true, subtree: true, characterData: true });
  return () => {
    stopResizes();
    changes.disconnect();
    cancelAnimationFrame(frame);
    host.style.removeProperty(NEEDS_YOU_FLOOR_VARIABLE);
  };
}

/**
 * The Needs you box, under the chat or opened from the sidebar header: what changed while the user
 * was away, what needs them, what they put off, what the system and automation are stuck on, and
 * what finished that they have not seen. Only the Needs you rows and System items count for the
 * badge.
 */
export function SidebarNeedsYouPanel(props: {
  rows: readonly ReactNode[];
  laterRows: readonly ReactNode[];
  /** Blockers that are not threads: below the threads that wait, above the finished ones. */
  blockers: SystemBlockerSelection;
  /** Starts the guided sign-in walk, which the sidebar owns so it outlives the box. */
  onSignIn: (entries: ReadonlyArray<DetectedManualStepEntry>) => void;
  repairs: ReadonlyArray<AutomationRepairGroup>;
  onOpenRepair: (ref: ScopedThreadRef) => void;
  finishedRows: readonly ReactNode[];
  onSettleAllFinished: () => void;
  whileAway: WhileAwaySummary | null;
  onCaughtUp: () => void;
  /** Lets the sidebar know whether focus sits in the box, for when the box goes away. */
  focusProps?: Pick<HTMLAttributes<HTMLElement>, "onFocus" | "onBlur">;
  /** Floating in the sidebar header popover rather than anchored at the bottom of the chat column. */
  floating?: boolean;
}) {
  const [laterOpen, setLaterOpen] = useState(false);
  const [finishedOpen, setFinishedOpen] = useState(true);
  const [keysShown, setKeysShown] = useState(false);
  const systemCount = props.blockers.blockers.length;
  const waitingCount = props.rows.length + props.laterRows.length;
  const needsYou = waitingCount + systemCount > 0;
  const hasRows = waitingCount + props.finishedRows.length > 0;
  const restShown = systemCount + props.repairs.length + props.finishedRows.length > 0;
  const wrapperRef = useRef<HTMLDivElement>(null);
  const awayShown = props.whileAway !== null;
  const threadsShown = waitingCount > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the drawn parts, again whenever one comes or goes
  useLayoutEffect(
    () => (wrapperRef.current ? holdFloors(wrapperRef.current) : undefined),
    [
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A part that comes or goes changes what is measured and watched.
      awayShown,
      needsYou,
      threadsShown,
      restShown,
    ],
  );
  return (
    <div
      ref={wrapperRef}
      className="group/needs-you relative flex min-h-0 flex-col"
      onBlur={(event) => {
        const wrapper = event.currentTarget;
        const { relatedTarget, target } = event;
        if (relatedTarget !== null) {
          if (!wrapper.contains(relatedTarget)) setKeysShown(false);
          return;
        }
        // With no destination the user left, unless the control went away or is busy, or the
        // window lost focus. A removal finishes after this handler, so look then.
        queueMicrotask(() => {
          if (
            target.isConnected &&
            !target.matches(":disabled") &&
            !wrapper.contains(document.activeElement)
          ) {
            setKeysShown(false);
          }
        });
      }}
    >
      <section
        {...workspaceAreaProps("needs-you", 6, props.floating ? undefined : t("Needs you"))}
        {...{ [OWNS_LETTER_KEYS_ATTRIBUTE]: "" }}
        {...props.focusProps}
        onKeyDown={(event) => {
          if (event.key !== "?" || event.repeat || event.altKey || event.ctrlKey || event.metaKey)
            return;
          event.preventDefault();
          setKeysShown((shown) => !shown);
        }}
        className={cn(
          // Two scrollers side by side, never one in another: the threads that wait, and below
          // them the rest. The box itself scrolls only when its host cannot give it both floors.
          // Its own text size, so inline actions read alike under the chat and over the thread list.
          "flex min-h-0 flex-col overflow-y-auto overscroll-contain rounded-2xl border bg-sidebar p-1.5 text-sm text-sidebar-foreground",
          props.floating ? "shadow-lg" : "shadow-sm",
          needsYou ? "border-warning/40" : "border-border",
        )}
      >
        {props.whileAway ? (
          <WhileAwayStrip summary={props.whileAway} onCaughtUp={props.onCaughtUp} />
        ) : null}
        {needsYou ? (
          <ul role="none" className="shrink-0">
            <SidebarNeedsYouHeader count={needsYouBadgeCount(props.rows.length, systemCount)} />
          </ul>
        ) : null}
        {/* Takes no space of its own: the keyboard covers both trees, and lets go when no thread is
            left to return to. */}
        <NeedsYouFloatingContext value={props.floating === true}>
          <div ref={hasRows ? attachTriageTree : undefined} className="contents">
            {waitingCount > 0 ? (
              <ul
                role="tree"
                aria-label={t("Threads needing you")}
                // With only put-off threads (shrink 1e8) this list gives way first, then the rest
                // (1e4). Shrink is shared by factor times height, so steps of 1e4 leave the higher
                // scroller whole to the pixel. Keep factors >= 1: a sum below 1 shrinks only that
                // share of the overflow.
                data-needs-you-list=""
                className={cn(
                  "flex flex-col gap-px overflow-y-auto overscroll-contain",
                  props.rows.length > 0 ? "min-h-8" : "min-h-7 shrink-[100000000]",
                )}
              >
                {props.rows}
                {props.laterRows.length > 0 ? (
                  <>
                    <GroupRow
                      id={NEEDS_YOU_LATER_ROW_ID}
                      divided={props.rows.length > 0}
                      open={laterOpen}
                      onToggle={() => setLaterOpen((open) => !open)}
                      label={t("Later")}
                      count={props.laterRows.length}
                    />
                    {laterOpen ? props.laterRows : null}
                  </>
                ) : null}
              </ul>
            ) : null}
            {restShown && needsYou ? (
              <div aria-hidden className={cn("shrink-0", GROUP_DIVIDER_CLASS)} />
            ) : null}
            {/* Stays mounted while empty, so the System group can still move focus off its last row. */}
            {/* Its floor is a group heading, or the System heading and first action while open. */}
            <div
              hidden={!restShown}
              data-needs-you-list=""
              data-needs-you-rest=""
              className="min-h-[max(1.75rem,var(--needs-you-rest-floor,0px))] shrink-[10000] overflow-y-auto overscroll-contain"
            >
              {/* Grows with what it holds, so a resize says when the floor may have moved. */}
              <div>
                <SidebarNeedsYouSystemGroup selection={props.blockers} onSignIn={props.onSignIn} />
                <AutomationRepairRows groups={props.repairs} onOpen={props.onOpenRepair} />
                {props.finishedRows.length > 0 ? (
                  <FinishedTree
                    divided={systemCount + props.repairs.length > 0}
                    open={finishedOpen}
                    onToggle={() => setFinishedOpen((open) => !open)}
                    onSettleAll={props.onSettleAllFinished}
                    rows={props.finishedRows}
                  />
                ) : null}
              </div>
            </div>
          </div>
        </NeedsYouFloatingContext>
        {props.floating ? <TriageKeysLegend shown={keysShown} floating /> : null}
      </section>
      <TriageKeysCue shown={keysShown} />
      {props.floating ? null : <TriageKeysLegend shown={keysShown} floating={false} />}
    </div>
  );
}

function FinishedTree(props: {
  divided: boolean;
  open: boolean;
  onToggle: () => void;
  onSettleAll: () => void;
  rows: readonly ReactNode[];
}) {
  return (
    <ul
      role="tree"
      aria-label={t("Finished, not seen")}
      className={cn("flex flex-col gap-px", props.divided && GROUP_DIVIDER_CLASS)}
    >
      <GroupRow
        id={FINISHED_NOT_SEEN_ROW_ID}
        open={props.open}
        onToggle={props.onToggle}
        onSettle={props.onSettleAll}
        label={t("Finished, not seen")}
        count={props.rows.length}
        action={
          <InlineButton
            tone="muted"
            aria-label={tn(
              props.rows.length,
              "Settle all, {count} finished thread",
              "Settle all, {count} finished threads",
            )}
            onClick={(event) => {
              event.stopPropagation();
              props.onSettleAll();
            }}
          >
            {t("Settle all")}
          </InlineButton>
        }
      />
      {props.open ? props.rows : null}
    </ul>
  );
}

/** A collapsible group heading inside the box's tree, and the Tab stop its rows are reached from. */
function GroupRow(props: {
  id: string;
  divided?: boolean;
  open: boolean;
  onToggle: () => void;
  onSettle?: () => void;
  label: string;
  count: number;
  action?: ReactNode;
}) {
  const floating = use(NeedsYouFloatingContext);
  const handleKeyDown = (event: KeyboardEvent) =>
    handleTriageKeyDown(event, {
      open: props.onToggle,
      settle: props.onSettle,
      leaveOnEscape: !floating,
    });
  return (
    <li role="none" className={cn("list-none", props.divided && GROUP_DIVIDER_CLASS)}>
      <div
        role="treeitem"
        tabIndex={0}
        data-sidebar-row={props.id}
        aria-label={t("{label} ({count})", { label: props.label, count: props.count })}
        aria-expanded={props.open}
        onClick={props.onToggle}
        onKeyDown={handleKeyDown}
        className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none select-none hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0", props.open && "rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        {props.action}
        <span className="tabular-nums">{props.count}</span>
      </div>
    </li>
  );
}

/**
 * What finished or recovered while the user was away, until they say they have caught up. What
 * needs them now is the Needs you heading's count, so the strip does not repeat it.
 */
function WhileAwayStrip(props: { summary: WhileAwaySummary; onCaughtUp: () => void }) {
  const { finished, recovered } = props.summary;
  return (
    <div className="mb-1 shrink-0 rounded-xl bg-sidebar-row-hover/60 px-2 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate font-medium">{t("While you were away")}</p>
        <InlineButton tone="muted" onClick={props.onCaughtUp}>
          {t("Caught up")}
        </InlineButton>
      </div>
      <ul className="flex flex-wrap gap-x-3 text-muted-foreground">
        {finished > 0 ? (
          <li className="flex items-center gap-1.5">
            <CircleCheckIcon aria-hidden className="size-3.5 shrink-0" />
            {tn(finished, "{count} finished", "{count} finished")}
          </li>
        ) : null}
        {recovered > 0 ? (
          <li className="flex items-center gap-1.5">
            <RotateCcwIcon aria-hidden className="size-3.5 shrink-0" />
            {tn(recovered, "{count} recovered", "{count} recovered")}
          </li>
        ) : null}
      </ul>
    </div>
  );
}

const TRIAGE_KEY_LIST = [
  ["J K", "move"],
  ["A", "approve"],
  ["D", "decline"],
  ["L", "later"],
  ["E", "settle"],
  ["↵", "open"],
  ["Esc", "leave"],
  ["?", "hideKeys"],
] as const;

/**
 * The box's `?` cue on its lower edge while keyboard focus sits in the box, sitting in the box's
 * padding and inset so it covers nothing.
 */
function TriageKeysCue(props: { shown: boolean }) {
  return (
    <span
      hidden={props.shown}
      className="pointer-events-none invisible absolute bottom-0 left-1/2 z-10 -translate-x-1/2 translate-y-1/2 rounded-full border bg-sidebar px-1.5 text-2xs leading-3.5 text-muted-foreground group-has-[:focus-visible]/needs-you:visible"
    >
      {t("? for keys")}
    </span>
  );
}

/**
 * Lists the box's triage keys after `?` until pressed again or focus leaves: above the box under
 * the chat, or in-flow at the foot of the floating box so it never covers rows or the header.
 */
function TriageKeysLegend(props: { shown: boolean; floating: boolean }) {
  const labels = {
    move: t("move"),
    approve: t("approve"),
    decline: t("decline"),
    later: t("later"),
    settle: t("settle"),
    open: t("open"),
    leave: t("leave"),
    hideKeys: t("hide keys"),
  };
  return (
    <div
      aria-live="polite"
      className={props.floating ? "shrink-0" : "absolute inset-x-0 bottom-full z-10 mb-1"}
    >
      {props.shown ? (
        <p
          className={cn(
            "invisible flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border bg-popover px-2 py-1 text-2xs text-muted-foreground group-focus-within/needs-you:visible",
            props.floating ? "mt-1" : "shadow-md",
          )}
        >
          {TRIAGE_KEY_LIST.map(([key, action]) => (
            <span key={action} className="inline-flex items-center gap-1">
              <Kbd variant="outline">{key}</Kbd> {labels[action]}
            </span>
          ))}
        </p>
      ) : null}
    </div>
  );
}
