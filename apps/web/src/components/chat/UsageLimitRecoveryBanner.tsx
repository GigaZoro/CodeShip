import { t, msg } from "~/i18n";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { providerDriverDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  apiCreditCheckDescription,
  describeLimitWaitReason,
} from "@t3tools/client-runtime/usage-holds";
import {
  type EnvironmentId,
  type ProviderInstanceId,
  type ProviderLimitAlternative,
  type ProviderThreadLimitStandResult,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2LimitRecoveryUpdate,
  type ProviderRetryUsageLimitResult,
  type RunId,
  type ServerProvider,
} from "@t3tools/contracts";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import type { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import { apiCreditCheckBlocker } from "@t3tools/shared/apiCredits";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { limitRecoveryOwnsSnooze } from "@t3tools/client-runtime/state/thread-execution";
import {
  CHATGPT_APP_CAP_CODE,
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  apiCreditExpiresAt,
} from "@t3tools/shared/usageLimits";
import { Link } from "@tanstack/react-router";
import { GaugeIcon } from "lucide-react";
import { useState } from "react";
import { useDeadlinePassed, useNowAfter } from "../../hooks/useDeadline";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { Button, InlineButton } from "../ui/button";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import type { ThreadNotice } from "./threadNoticeSlot.logic";
import { ContinueOnButtons } from "./ProviderLimitBanner";
import { RetryAccountButton } from "./RetryAccountButton";
import { copyAdminRequest } from "./ThreadErrorBanner";

type RecoveryProps = {
  runId: RunId;
  errorCode: string | null;
  resetAt: string | null;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  resetPassed?: boolean;
  displayPassed?: boolean;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
  /** Ends the account's hold so its next turn tries it again; absent when the account is unknown. */
  onRetryAccount?: () => Promise<ProviderRetryUsageLimitResult>;
  onCheckApiCredit?: (() => Promise<ProviderRetryUsageLimitResult>) | undefined;
  credit?: ServerProviderApiCredit | undefined;
  creditNow?: number;
  /** The account's provider settings, where its sign-in can be switched. */
  signInSettings?: { environmentId: EnvironmentId; instanceId: ProviderInstanceId };
  /** Why automatic switching did not move this chat, and other providers that can run it now. */
  limitStand?: NonNullable<ProviderThreadLimitStandResult["limited"]> | null;
  providers?: ReadonlyArray<ServerProvider>;
  onContinueOn?: (alternative: ProviderLimitAlternative) => Promise<void>;
};

export function usageLimitRecoveryHandlesStand(errorCode: string | null | undefined): boolean {
  return (
    errorCode !== "api_credit_exhausted" &&
    errorCode !== CHATGPT_APP_CAP_CODE &&
    errorCode !== CHATGPT_WORKSPACE_USAGE_LIMIT_CODE
  );
}

export function isActiveUsageLimitRecoveryState(input: {
  readonly runtimeStatus: string | null | undefined;
  readonly lastErrorClass: string | null | undefined;
  readonly latestRun: { readonly status: string } | null | undefined;
}): boolean {
  return (
    input.runtimeStatus === "failed" &&
    input.lastErrorClass === "usage_limit" &&
    input.latestRun?.status === "failed"
  );
}

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitRecoveryScheduleState(
  props: Pick<
    RecoveryProps,
    "runId" | "resetAt" | "stoppedAt" | "settled" | "requestPending" | "recovery" | "snoozedUntil"
  >,
) {
  // The server refuses recovery changes while a request is pending.
  const canSchedule =
    !props.settled &&
    !props.requestPending &&
    props.resetAt !== null &&
    Date.parse(props.resetAt) > Date.parse(props.stoppedAt);
  const resumes =
    canSchedule &&
    props.recovery?.runId === props.runId &&
    props.recovery.resetAt === props.resetAt &&
    props.recovery.autoResume;
  const displayAt =
    resumes &&
    props.resetAt &&
    props.snoozedUntil &&
    Date.parse(props.snoozedUntil) > Date.parse(props.resetAt)
      ? props.snoozedUntil
      : props.resetAt;
  return { canSchedule, resumes, displayAt };
}

export function useUsageLimitRecoveryBannerItem(
  props: RecoveryProps | null,
  resolve: typeof t = t,
): ThreadNotice | null {
  const displayAt = props === null ? null : limitRecoveryScheduleState(props).displayAt;
  const resetPassed = useDeadlinePassed(props === null ? null : parseEpochMs(props.resetAt));
  const displayPassed = useDeadlinePassed(parseEpochMs(displayAt));
  const creditNow = useNowAfter(
    props?.credit ? parseEpochMs(apiCreditExpiresAt(props.credit)) : null,
  );
  if (props === null) return null;
  return usageLimitRecoveryBannerItem({ ...props, resetPassed, displayPassed, creditNow }, resolve);
}

export function usageLimitRecoveryBannerItem(
  props: RecoveryProps,
  resolve: typeof t = t,
): ThreadNotice {
  const { runId, errorCode, resetAt, timestampFormat } = props;
  const { canSchedule, resumes, displayAt } = limitRecoveryScheduleState(props);
  const resetAtMs = parseEpochMs(resetAt);
  const displayAtMs = parseEpochMs(displayAt);
  const resetPassed = props.resetPassed ?? (resetAtMs !== null && resetAtMs <= Date.now());
  const displayPassed = props.displayPassed ?? (displayAtMs !== null && displayAtMs <= Date.now());
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const appCap = errorCode === CHATGPT_APP_CAP_CODE;
  const chatGptLimit = workspaceLimit || appCap || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const recoveryActions = canSchedule ? (
    <RecoveryActions key={`${runId}:${resetAt}`} {...props} />
  ) : null;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const formattedTime = shownAt
    ? formatUpcomingTimestamp(shownAt, timestampFormat, undefined, undefined, resolve)
    : null;
  const resetDescription =
    formattedTime !== null
      ? resumesUpcoming
        ? resolve(msg("Resumes {time}"), { time: formattedTime })
        : resetPassed
          ? resolve(msg("Reset {time}"), { time: formattedTime })
          : resolve(msg("Resets {time}"), { time: formattedTime })
      : resolve(msg("Reset time unavailable; retry manually"));
  const stand = props.limitStand ?? null;
  const standWaitReason =
    stand === null
      ? null
      : describeLimitWaitReason(stand.reason, providerDriverDisplayName(stand.driver));
  const standExtras = [
    standWaitReason,
    stand !== null && stand.alternatives.length > 0
      ? resolve(msg("Another provider can run this chat now."))
      : null,
  ].filter((part): part is string => part !== null);
  const combinedResetDescription =
    standExtras.length === 0 ? resetDescription : `${resetDescription}. ${standExtras.join(" ")}`;
  const continueOnActions =
    stand !== null && stand.alternatives.length > 0 && props.onContinueOn ? (
      <ContinueOnButtons
        alternatives={stand.alternatives}
        providers={props.providers ?? []}
        onContinueOn={props.onContinueOn}
      />
    ) : null;
  if (errorCode === "api_credit_exhausted") {
    const blocker = apiCreditCheckBlocker(props.credit, props.creditNow ?? Date.now());
    return {
      id: `usage-limit-recovery:${runId}`,
      producer: "usageLimitRecovery",
      variant: "warning",
      icon: <GaugeIcon />,
      title: resolve(msg("API credit exhausted")),
      group: "environment",
      description: blocker ?? apiCreditCheckDescription(resolve),
      actions:
        blocker === null && props.onCheckApiCredit ? (
          <RetryAccountButton
            apiCredit
            onRetry={props.onCheckApiCredit}
            formatTime={(isoDate) =>
              formatUpcomingTimestamp(isoDate, timestampFormat, undefined, undefined, resolve)
            }
          />
        ) : null,
    };
  }
  if (!chatGptLimit) {
    return {
      id: `usage-limit-recovery:${runId}`,
      producer: "usageLimitRecovery",
      variant: "warning",
      group: "environment",
      icon: <GaugeIcon />,
      title: resolve(msg("Usage limit reached")),
      description: combinedResetDescription,
      actions:
        recoveryActions || continueOnActions ? (
          <>
            {continueOnActions}
            {recoveryActions}
          </>
        ) : null,
    };
  }
  if (appCap) {
    return {
      id: `usage-limit-recovery:${runId}`,
      producer: "usageLimitRecovery",
      variant: "warning",
      group: "environment",
      icon: <OpenAI aria-hidden="true" />,
      title: resolve(msg("ChatGPT's app limit stopped this account")),
      description: resolve(
        msg(
          "The plan still has room, and no ChatGPT setting lifts this limit. Try again, or sign the account in with Codex's own login. CodeShip tries it again by itself every hour.",
        ),
      ),
      actions: (
        <>
          {props.onRetryAccount ? (
            <RetryAccountButton
              onRetry={props.onRetryAccount}
              formatTime={(isoDate) =>
                formatUpcomingTimestamp(isoDate, timestampFormat, undefined, undefined, resolve)
              }
              resumes={resumesUpcoming && !limitRecoveryOwnsSnooze(props)}
            />
          ) : null}
          {props.signInSettings ? (
            <Button
              size="xs"
              variant="ghost"
              render={<Link to="/settings/providers" search={props.signInSettings} />}
            >
              {t("Switch sign-in")}
            </Button>
          ) : null}
          {recoveryActions}
        </>
      ),
    };
  }
  // OpenAI's partner guidelines specify this ChatGPT notice and its actions.
  return {
    id: `usage-limit-recovery:${runId}`,
    producer: "usageLimitRecovery",
    variant: "warning",
    group: "environment",
    icon: <OpenAI aria-hidden="true" />,
    title: resolve(msg("ChatGPT usage limit reached")),
    description: workspaceLimit
      ? resolve(
          msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."),
        )
      : combinedResetDescription,
    actions: (
      <>
        {workspaceLimit ? null : continueOnActions}
        {recoveryActions}
        {workspaceLimit ? (
          <Button size="xs" variant="ghost" onClick={copyAdminRequest}>
            {t("Copy request for admin")}
          </Button>
        ) : (
          <ChatGptUsageButton size="xs" variant="ghost" />
        )}
      </>
    ),
  };
}

function RecoveryActions({ runId, resetAt, recovery, snoozedUntil, onChange }: RecoveryProps) {
  const [pending, setPending] = useState<"resume" | "snooze" | null>(null);

  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  // The server leaves snoozedUntil in place after the timer wakes the thread,
  // so a snooze whose reset has passed is no longer active.
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null || pending !== null) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      toastManager.add({
        type: "error",
        title: t(msg("Could not snooze thread")),
        description: t(msg("The reset time has passed. Retry the thread manually.")),
      });
      // The deadline timer can lag after a throttled tab or sleep; disable now.
      deadlineStore(Date.parse(resetAt)).refresh();
      return;
    }
    setPending(action);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title:
          action === "resume"
            ? t(msg("Could not change auto-resume"))
            : t(msg("Could not snooze thread")),
        description: thrownErrorMessage(cause, t) ?? t(msg("An error occurred.")),
      });
    }
    setPending(null);
  }
  // Inline errors would widen the actions column and crush the title.
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 pointer-coarse:gap-y-5">
      <InlineButton
        touchTarget="overlay"
        disabled={pending !== null}
        onClick={() => void toggle("resume")}
      >
        {pending === "resume"
          ? t("Saving...")
          : scheduled
            ? t("Cancel auto-resume")
            : resetPassed
              ? t("Resume now")
              : t("Resume at reset")}
      </InlineButton>
      <InlineButton
        touchTarget="overlay"
        disabled={pending !== null || (!snoozed && resetPassed)}
        onClick={() => void toggle("snooze")}
      >
        {pending === "snooze" ? t("Saving...") : snoozed ? t("Wake now") : t("Snooze until reset")}
      </InlineButton>
    </span>
  );
}
