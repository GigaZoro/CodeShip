import { t } from "~/i18n";
import { InfoIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { observeResize } from "~/lib/observeResize";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerBanner, type ComposerBannerVariant } from "./ComposerBanner";

/**
 * Where a notice sits in the stack. The machine comes first, then what needs you; the
 * order is fixed so rows never trade places as notices come and go.
 */
export type ComposerBannerGroup = "environment" | "attention";

export interface ComposerBannerStackItem {
  readonly id: string;
  readonly variant: ComposerBannerVariant;
  readonly group?: ComposerBannerGroup;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly titleOwnsDetails?: boolean;
  readonly description?: ReactNode;
  readonly children?: ReactNode;
  readonly actions?: ReactNode;
  readonly dismissLabel?: string;
  readonly onDismiss?: () => void;
}

const GROUPS = ["environment", "attention"] as const;

const FADE_IN =
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

/**
 * Notices about sending from this composer, each its own attached card. Consecutive cards join
 * edge to edge, and the last joins the composer or the drawer below it. Detached cards stand
 * apart instead, for layouts where the composer must not move when a notice appears.
 */
export function ComposerBannerStack({
  items,
  detached = false,
}: {
  readonly items: ReadonlyArray<ComposerBannerStackItem>;
  readonly detached?: boolean;
}) {
  const ordered = GROUPS.flatMap((group) =>
    items.filter((item) => (item.group ?? "attention") === group),
  );
  if (detached) {
    return ordered.map((item) => (
      <div key={item.id} data-composer-banner-stack="true" className={FADE_IN}>
        <NoticeCard item={item} detached />
      </div>
    ));
  }
  return ordered.map((item) => (
    <ComposerBanner.Attachment key={item.id} data-composer-banner-stack="true" className={FADE_IN}>
      <NoticeCard item={item} />
    </ComposerBanner.Attachment>
  ));
}

const SUBPIXEL_ROUNDING = 0.001;

export function NoticeText({
  children,
  className,
  detailsLabel,
  triggerSize = "icon-xs",
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly detailsLabel: string;
  readonly triggerSize?: "icon-xs" | "icon-tiny";
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const [overflow, setOverflow] = useState<{
    width: number;
    content: string;
    interactive: boolean;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only layout knows when the full notice stops fitting
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const scope = text.closest("[data-notice-scope]");
    const row = text.parentElement?.parentElement;
    const range = document.createRange();
    const measure = () => {
      // A Range excludes the positioned hit areas of inline actions.
      range.selectNodeContents(text);
      const natural = range.getBoundingClientRect().width;
      const trigger = detailsRef.current;
      const gap = row ? Number.parseFloat(getComputedStyle(row).columnGap) || 0 : 0;
      const style = trigger && getComputedStyle(trigger);
      const recovered =
        trigger && style
          ? trigger.getBoundingClientRect().width +
            gap +
            Number.parseFloat(style.marginInlineStart) +
            Number.parseFloat(style.marginInlineEnd)
          : 0;
      const clipped = natural > text.getBoundingClientRect().width + recovered + SUBPIXEL_ROUNDING;
      const width = scope?.clientWidth ?? text.clientWidth;
      const content = text.textContent ?? "";
      const interactive = text.querySelector("button, a[href]") !== null;
      setOverflow((previous) => {
        // An extra button can wrap the actions and make its own row wider.
        const unchanged = previous?.content === content && previous.interactive === interactive;
        if (!clipped && !(scope && unchanged && width <= previous.width)) return null;
        return unchanged ? previous : { width, content, interactive };
      });
    };
    measure();
    const unobserve = observeResize(scope ? [text, scope] : text, measure);
    const mutations = new MutationObserver(measure);
    mutations.observe(text, { childList: true, subtree: true, characterData: true });
    return () => {
      unobserve();
      mutations.disconnect();
    };
  }, []);

  return (
    <span className="contents">
      <span
        ref={textRef}
        className={className}
        style={overflow === null ? { overflow: "visible" } : undefined}
        inert={overflow?.interactive}
      >
        {children}
      </span>
      {overflow ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            render={
              <Button
                ref={detailsRef}
                size={triggerSize}
                variant="ghost-muted"
                aria-label={detailsLabel}
                className="flex-none self-center pointer-coarse:mx-3.5"
              />
            }
          >
            <InfoIcon />
          </PopoverTrigger>
          <PopoverPopup
            aria-label={t("Notice details")}
            tooltipStyle
            side="top"
            className="max-w-[min(30rem,calc(100vw-2rem))] whitespace-normal wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal] [&_[data-slot=inline-button]]:max-w-full"
          >
            <ComposerBanner.Scroll>
              {overflow.interactive ? children : overflow.content}
            </ComposerBanner.Scroll>
          </PopoverPopup>
        </Popover>
      ) : null}
    </span>
  );
}

function NoticeCard({
  item,
  detached = false,
}: {
  readonly item: ComposerBannerStackItem;
  readonly detached?: boolean;
}) {
  return (
    <ComposerBanner.Root
      variant={item.variant}
      detached={detached}
      density="comfortable"
      data-chat-composer-collapsed-controls="true"
    >
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
          {item.icon}
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="min-h-(--composer-banner-icon-column) whitespace-nowrap">
          {item.titleOwnsDetails ? (
            item.title
          ) : (
            <NoticeText
              detailsLabel={
                typeof item.title === "string"
                  ? t("Show details: {title}", { title: item.title })
                  : t("Show notice details")
              }
              className="min-w-0 truncate"
            >
              <span className="font-medium">{item.title}</span>
              {item.description ? (
                <span className="text-muted-foreground"> {item.description}</span>
              ) : null}
            </NoticeText>
          )}
        </ComposerBanner.Content>
        {item.actions || item.onDismiss ? (
          <ComposerBanner.Actions className="min-w-14 max-w-full gap-2 sm:min-w-12 pointer-coarse:gap-5">
            {item.actions}
            {item.onDismiss ? (
              <ComposerBanner.Dismiss
                aria-label={item.dismissLabel ?? t("Dismiss warning")}
                onClick={item.onDismiss}
              />
            ) : null}
          </ComposerBanner.Actions>
        ) : null}
      </ComposerBanner.Row>
      {item.children ? <ComposerBanner.Children>{item.children}</ComposerBanner.Children> : null}
    </ComposerBanner.Root>
  );
}
