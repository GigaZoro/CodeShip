import { useUsageLimitNow, useUsageLimitWorkspaces } from "../../hooks/useUsageNow";
import { useAtomValue } from "@effect/atom-react";
import {
  collectLimitAccounts,
  collectLimitPools,
  cursorUsageWindowDetails,
  displayLimitWindows,
  formatDuration,
  currentLimitWindow,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  usageLimitTone,
} from "@t3tools/shared/usageLimits";
import { Fragment } from "react";

import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import type { ProgressRingTone } from "../ui/progress-ring";
import { t, tn } from "~/i18n";

export function useLimitAccounts() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const workspaces = useUsageLimitWorkspaces();
  return collectLimitAccounts(presentations, workspaces);
}

export function limitTone(remainingPercent: number): ProgressRingTone {
  return usageLimitTone(remainingPercent) ?? "default";
}

const toneTextClassName: Record<ProgressRingTone, string> = {
  default: "text-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
};

export function limitPoolLabel(pool: LimitPool): string {
  return providerClients.get(pool.driver)?.label ?? String(pool.driver);
}

export function limitWindowLabel(pool: LimitPool, window: LimitPoolWindow): string {
  const label =
    (pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool)?.label : undefined) ??
    window.label;
  const original = pool.windows.find((w) => w.kind === window.kind && w.id === window.id);
  if (!original || original.members.length === window.members.length) return label;
  return [
    label,
    t("{done} of {total} updated", {
      done: window.members.length,
      total: original.members.length,
    }),
  ].join(" · ");
}

/** Remaining quota per provider window, pooled across accounts, for the rail popover. */
export function UsageLimitsGlance({ accounts }: { readonly accounts: readonly LimitAccount[] }) {
  const now = useUsageLimitNow(undefined, false);
  // Accounts whose limits could not be read are explained on the Usage page.
  const pools = collectLimitPools(accounts, now).filter((pool) => pool.windows.length > 0);
  if (pools.length === 0) {
    return <p className="text-xs text-muted-foreground">{t("No usage limits reported yet.")}</p>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2.5 text-xs">
      {pools.map((pool) => {
        const label = limitPoolLabel(pool);
        return (
          <section
            key={pool.driver}
            aria-label={label}
            className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1"
          >
            <h3 className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
              <ProviderInstanceIcon
                driverKind={pool.driver}
                displayName={label}
                indicatorBackground="var(--popover)"
                className="size-4"
                iconClassName="size-3.5 text-foreground/80"
              />
              <span className="truncate">{label}</span>
              {pool.accounts.length > 1 ? (
                <span className="shrink-0 font-normal text-muted-foreground">
                  · {tn(pool.accounts.length, "{count} account", "{count} accounts")}
                </span>
              ) : null}
            </h3>
            <dl className="grid min-w-0 flex-auto grid-cols-[minmax(0,1fr)_auto_auto] gap-x-2 gap-y-0.5">
              {displayLimitWindows(pool).map((window) => {
                const current = currentLimitWindow(window, now);
                const nextReset = current?.resets[0];
                return (
                  <Fragment key={`${window.kind}:${window.id}`}>
                    <dt className="wrap-anywhere text-muted-foreground">
                      {limitWindowLabel(pool, current ?? window)}
                    </dt>
                    <dd
                      className={cn(
                        "text-end font-medium tabular-nums",
                        current
                          ? toneTextClassName[limitTone(current.remainingPercent)]
                          : "col-span-2 text-muted-foreground",
                      )}
                    >
                      {current
                        ? t("{percent}% left", { percent: current.remainingPercent })
                        : t("Awaiting update")}
                    </dd>
                    {current ? (
                      <dd className="text-end text-muted-foreground tabular-nums">
                        {nextReset ? <LimitCountdown at={nextReset.at} /> : null}
                      </dd>
                    ) : null}
                  </Fragment>
                );
              })}
            </dl>
          </section>
        );
      })}
    </div>
  );
}

export function LimitCountdown({ at }: { readonly at: number }) {
  const now = useUsageLimitNow();
  if (at <= now) return null;
  const duration = formatDuration(at - now);
  return (
    <>
      <span className="sr-only">{t("resets in {duration}", { duration })}</span>
      <span aria-hidden>↻ {duration}</span>
    </>
  );
}
