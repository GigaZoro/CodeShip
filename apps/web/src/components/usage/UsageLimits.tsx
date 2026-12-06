import { msg, t, type Message } from "~/i18n";
import { useUsageLimitNow, useUsageLimitWorkspaces } from "../../hooks/useUsageNow";
import { connectionMayStillAnswer } from "@t3tools/client-runtime/connection";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditOutcome,
  ProviderConsumeResetCreditInput,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
  UsageProviderKind,
} from "@t3tools/contracts";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectAccountFailover,
  collectLimitAccounts,
  showsRelativeLimitTimes,
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { GaugeIcon, TrendingDownIcon, TrendingUpIcon } from "lucide-react";

import { type ComponentProps, Fragment, useEffect, useLayoutEffect, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import { formatResetsIn, resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import { PROVIDER_PRESENTATION } from "./usageProviders";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const PACE: Record<
  LimitPace,
  { readonly label: Message; readonly short: Message; readonly icon: typeof GaugeIcon }
> = {
  ahead: {
    label: msg("Ahead of pace: spending faster than the window elapses"),
    short: msg("Ahead of pace"),
    icon: TrendingUpIcon,
  },
  on: { label: msg("On pace with the window"), short: msg("On pace"), icon: GaugeIcon },
  under: {
    label: msg("Under pace: headroom left for the rest of the window"),
    short: msg("Under pace"),
    icon: TrendingDownIcon,
  },
};

function barColor(driver: ServerProvider["driver"]): string {
  const presentation = Object.values(PROVIDER_PRESENTATION).find(
    (entry) => entry.driverKind === driver,
  );
  return presentation?.color ?? "var(--foreground)";
}

export function PaceIcon({
  pace,
  withLabel = false,
}: {
  readonly pace: LimitPace;
  readonly withLabel?: boolean;
}) {
  const Icon = PACE[pace].icon;

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={t(PACE[pace].label)}
          className="inline-flex items-center gap-1 text-muted-foreground"
        />
      }
      label={t(PACE[pace].label)}
    >
      <Icon className="size-3.5" aria-hidden />
      {withLabel ? <span aria-hidden>{t(PACE[pace].short)}</span> : null}
    </SharedTooltipTrigger>
  );
}

// The tick sits in a transparent gap cut from the bar, clamped so it stays inside at 0% and 100%.
// The gap is a clip-path slot rather than a mask: a mask composites its layer and re-antialiases
// the bar's rounded ends, and the polygon reaches 1px past the box so only the slot edges clip.
function paceMarkStyles(timeLeft: number | null) {
  if (timeLeft === null) return null;
  const at = `clamp(3px, ${timeLeft}%, calc(100% - 3px))`;
  const [left, right] = [`calc(${at} - 3px)`, `calc(${at} + 3px)`];
  const [near, far] = ["-1px", "calc(100% + 1px)"];
  return {
    tick: { left: at },
    gap: {
      clipPath: `polygon(${near} ${near}, ${left} ${near}, ${left} ${far}, ${right} ${far}, ${right} ${near}, ${far} ${near}, ${far} ${far}, ${near} ${far})`,
    },
    // For a track painted on an element that also draws focus rings, which a clip would cut.
    gappedTrack: {
      backgroundColor: "transparent",
      backgroundImage: `linear-gradient(to right, var(--color-muted) ${left}, transparent ${left}, transparent ${right}, var(--color-muted) ${right})`,
    },
  };
}

/**
 * Pace mark styles for the bar given the returned ref. Below 6px there is no room for the gap
 * and tick, so the bar draws neither, as the mobile bars do.
 */
function usePaceMark(timeLeft: number | null) {
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const [roomy, setRoomy] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the bar DOM width before paint and remeasures through a ResizeObserver
  useLayoutEffect(() => {
    if (!bar) return;
    const measure = () => setRoomy(bar.getBoundingClientRect().width >= 6);
    measure();
    return observeResize(bar, measure);
  }, [bar]);
  return [setBar, roomy ? paceMarkStyles(timeLeft) : null] as const;
}

function WindowBar({
  color,
  window,
  now,
}: {
  readonly color: string;
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);

  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [barRef, paceMark] = usePaceMark(timeLeft);
  const resetsIn = formatResetsIn(window, now, t);
  const resetsAt = window.resetsAt
    ? formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, t)
    : null;
  const label = window.label;
  const summary =
    timeLeft === null
      ? resetsIn
        ? t("{label}: {remaining}% left, {resetsIn}", { label, remaining, resetsIn })
        : t("{label}: {remaining}% left", { label, remaining })
      : resetsIn
        ? t("{label}: {remaining}% left, {timeLeft}% of the window left, {resetsIn}", {
            label,
            remaining,
            timeLeft,
            resetsIn,
          })
        : t("{label}: {remaining}% left, {timeLeft}% of the window left", {
            label,
            remaining,
            timeLeft,
          });

  return (
    <SharedTooltipTrigger
      render={
        <div
          ref={barRef}
          role="img"
          aria-label={summary}
          tabIndex={0}
          className="relative h-6 cursor-default rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        />
      }
      label={
        <>
          <div className="flex flex-col gap-0.5">
            <span className="text-foreground">
              {timeLeft !== null
                ? t("{remaining}% left · {timeLeft}% of the window left", { remaining, timeLeft })
                : t("{remaining}% left", { remaining })}
            </span>
            {timeLeft !== null ? (
              <span className="text-muted-foreground">
                {t("The line is where even spending would be.")}
              </span>
            ) : null}
            {resetsAt ? (
              <span className="text-muted-foreground">
                {resetsIn
                  ? t("Resets {resetsAt} · {resetsIn}", { resetsAt, resetsIn })
                  : t("Resets {resetsAt}", { resetsAt })}
              </span>
            ) : null}
          </div>
        </>
      }
    >
      {/* Clip both layers so the gap exposes even a translucent composer surface. */}
      <div className="absolute inset-0" style={paceMark?.gap}>
        <div className="absolute inset-x-0 inset-y-1.5 rounded-full bg-muted" />
        {remaining > 0 ? (
          <div
            className="absolute inset-y-1.5 left-0 rounded-full"
            style={{ width: `${remaining}%`, backgroundColor: color }}
          />
        ) : null}
      </div>
      {paceMark ? (
        <span
          aria-hidden
          className="absolute inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
          style={paceMark.tick}
        />
      ) : null}
    </SharedTooltipTrigger>
  );
}

export function LimitWindows({
  driver,
  accentColor,
  windows,
  now,
  compact = false,
}: {
  readonly driver: ServerProvider["driver"];
  readonly accentColor?: string | undefined;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly now: number;
  readonly compact?: boolean;
}) {
  const color = normalizeProviderAccentColor(accentColor) ?? barColor(driver);

  return (
    <div
      className={
        compact
          ? "grid grid-cols-[minmax(0,9rem)_minmax(3rem,1fr)_auto] gap-x-3 gap-y-0.5"
          : "grid grid-cols-[11rem_minmax(0,1fr)_7rem] gap-x-4 gap-y-1"
      }
    >
      {windows.map((window) => {
        const pace = paceOf(window, now);
        const resetsIn = formatResetsIn(window, now, t);
        return (
          <Fragment key={window.id}>
            <span className="flex min-w-0 items-center gap-2 text-xs">
              <span className="truncate text-muted-foreground">{window.label}</span>
              <span className="ms-auto shrink-0 font-medium text-foreground tabular-nums">
                {t("{remaining}% left", { remaining: remainingPercent(window) })}
              </span>
            </span>
            <WindowBar color={color} window={window} now={now} />
            <span className="flex items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
              {pace ? <PaceIcon pace={pace} /> : null}
              <span className="ms-auto shrink-0">{resetsIn ?? ""}</span>
            </span>
          </Fragment>
        );
      })}
    </div>
  );
}

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, Message> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

type ResetCreditActivity = {
  readonly label: string | undefined;
  readonly busy: boolean;
  readonly status: string | null;
  /** Mounted views of this credit; at zero a finished outcome is shown by the Limits page instead. */
  readonly owners: number;
};

/** A refresh can drop the account while its credit is being spent, so a redemption outlives its row. */
const resetCreditActivityAtom = Atom.make<ReadonlyMap<string, ResetCreditActivity>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("reset-credit-activity"),
);

const IDLE_ACTIVITY: ResetCreditActivity = {
  label: undefined,
  busy: false,
  status: null,
  owners: 0,
};

function useUpdateResetCreditActivity() {
  const setActivities = useAtomSet(resetCreditActivityAtom);
  // A new identity would re-run the owner effect, briefly dropping to zero owners and an idle outcome.
  return useStableCallback(
    (target: string, change: (activity: ResetCreditActivity) => ResetCreditActivity | null) =>
      setActivities((current) => {
        const next = new Map(current);
        const updated = change(current.get(target) ?? IDLE_ACTIVITY);
        if (updated === null || (updated.owners === 0 && !updated.busy && updated.status === null))
          next.delete(target);
        else next.set(target, updated);
        return next;
      }),
  );
}

/** Redemptions whose account left every view, so their outcome would otherwise go unseen. */
export function useUnownedResetCredits() {
  const activities = useAtomValue(resetCreditActivityAtom);
  const update = useUpdateResetCreditActivity();
  return {
    unowned: [...activities].flatMap(([target, activity]) =>
      activity.owners === 0 ? [{ target, ...activity }] : [],
    ),
    dismiss: (target: string) => update(target, () => null),
  };
}

export function useResetCredit(
  environmentId: EnvironmentId | null,
  input: ProviderConsumeResetCreditInput | null,
  label?: string,
) {
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });

  // Kept after close so the dialog's text survives its exit animation.
  const [choice, setChoice] = useState<ResetCreditChoice | null>(null);
  const target =
    environmentId === null || input === null ? null : JSON.stringify([environmentId, input]);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  if (confirmation !== null && confirmation !== target) setConfirmation(null);
  const confirming = confirmation !== null && confirmation === target;
  const setConfirming = (open: boolean) => setConfirmation(open ? target : null);
  const activity = useAtomValue(resetCreditActivityAtom).get(target ?? "");
  const busy = activity?.busy ?? false;
  const status = activity?.status ?? null;
  const update = useUpdateResetCreditActivity();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts this view as the credit's owner so an outcome only goes unowned when no view shows it
  useEffect(() => {
    if (target === null) return;
    update(target, (current) => ({ ...current, owners: current.owners + 1 }));
    return () =>
      update(target, (current) => {
        const owners = current.owners - 1;
        // An idle outcome leaves with its last view, as it did when the view held it.
        return {
          ...current,
          owners,
          status: owners === 0 && !current.busy ? null : current.status,
        };
      });
  }, [target, update]);

  const redeem = async () => {
    setConfirming(false);
    if (
      target === null ||
      environmentId === null ||
      !choice ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope)
    )
      return;
    update(target, (current) => ({ ...current, label, busy: true, status: null }));
    const result = await consume({ environmentId, input: choice.input });
    const outcome =
      result._tag === "Success"
        ? (result.value.warning ?? t(OUTCOME_TEXT[result.value.outcome]))
        : "error" in result.cause && result.cause.error instanceof Error
          ? result.cause.error.message
          : t("Could not use the reset credit.");
    update(target, (current) => ({ ...current, busy: false, status: outcome }));
  };

  const confirm = (next: ResetCreditChoice) => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthProvidersManageScope))
      return;
    setChoice(next);
    setConfirming(true);
  };

  return { canManageProviders, choice, confirming, setConfirming, confirm, busy, status, redeem };
}

/** Require confirmation because redemption spends credits. Mount outside popovers, which stack above
 * dialogs and unmount on close. */
export function ResetCreditDialog({
  open,
  onOpenChange,
  choice,
  onConfirm,
  disabled = false,
  finalFocus,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly choice: ResetCreditChoice | null;
  readonly onConfirm: () => void;
  readonly disabled?: boolean;
  readonly finalFocus?: ComponentProps<typeof AlertDialogPopup>["finalFocus"];
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("Use a reset credit?")}</AlertDialogTitle>
          <AlertDialogDescription>{choice?.confirmDescription}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{t("Cancel")}</AlertDialogClose>
          <Button disabled={disabled} onClick={onConfirm}>
            {t("Use credit")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function ResetCredits({
  environmentId,
  input,
  credits,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
}) {
  const { canManageProviders, choice, confirming, setConfirming, confirm, busy, status, redeem } =
    useResetCredit(environmentId, input);

  if (credits.availableCount === 0 && status === null) return null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {resetCreditChoices(credits, input, now, false, t).map((choice) => (
        <div key={choice.key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="tabular-nums">{choice.summary}</span>
          {choice.availableCount > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canManageProviders}
              onClick={() => confirm(choice)}
            >
              {busy ? t("Using…") : choice.actionLabel}
            </Button>
          ) : null}
        </div>
      ))}
      {status ? <span className="text-foreground">{status}</span> : null}
      <ResetCreditDialog
        open={confirming}
        onOpenChange={setConfirming}
        choice={choice}
        onConfirm={() => void redeem()}
        disabled={!canManageProviders}
      />
    </div>
  );
}

export function UsageLimitsSection({
  selectedEnvironmentIds,
  hiddenProviders,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const workspaces = useUsageLimitWorkspaces();
  const hiddenDrivers = new Set<ServerProvider["driver"]>(
    [...hiddenProviders].map((provider) => PROVIDER_PRESENTATION[provider].driverKind),
  );
  const isVisible = (driver: ServerProvider["driver"]) => !hiddenDrivers.has(driver);
  const selected = new Map(
    [...presentations].flatMap(([id, presentation]) => {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
      const config = presentation.serverConfig;
      if (hiddenDrivers.size === 0 || config === null) return [[id, presentation] as const];
      return [
        [
          id,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter((provider) => isVisible(provider.driver)),
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const accounts = source.accounts.filter((account) => isVisible(account.driver));
                return accounts.length === 0 && source.accounts.length > 0
                  ? []
                  : [{ ...source, accounts }];
              }),
            },
          },
        ] as const,
      ];
    }),
  );
  const accounts = collectLimitAccounts(selected, workspaces);
  const now = useUsageLimitNow(undefined, showsRelativeLimitTimes(accounts));
  // Limits arrive with the server config, so a machine still connecting has none to show yet.
  const connecting = [...selected.values()].filter(
    (presentation) =>
      presentation.serverConfig === null && connectionMayStillAnswer(presentation.connection.phase),
  );
  const emptyMessage =
    connecting.length > 0
      ? t("Connecting to {environments}…", {
          environments: connecting
            .map((presentation) => presentation.entry.target.label)
            .join(", "),
        })
      : undefined;
  return (
    <UsageLimitsPooled
      workspaces={workspaces}
      presentations={selected}
      now={now}
      getFailover={(now) => collectAccountFailover(selected, now)}
      {...(emptyMessage === undefined ? {} : { emptyMessage })}
    />
  );
}
