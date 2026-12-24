import { useAtomValue } from "@effect/atom-react";
import { ApiCreditBilling } from "./ApiCreditBilling";
import type { ApiCreditUsageRow, EnvironmentId } from "@t3tools/contracts";
import {
  type ApiCreditAccountView,
  apiCreditClaimSteps,
  formatApiCreditAmount,
  formatApiCreditExpiry,
  formatApiCreditNext,
  formatApiCreditTotal,
  formatUnlinkedApiCreditPlans,
  summarizeApiCredits,
} from "@t3tools/shared/apiCredits";
import { usageLimitTone } from "@t3tools/shared/usageLimits";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useRef, useState } from "react";
import { useUsageDocumentVisible, useUsageNow } from "../../hooks/useUsageNow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { SectionHeader } from "../SectionHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { getFormattingLocale, t } from "~/i18n";

export function ApiCredits({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const query = serverEnvironment.apiCreditUsage({ environmentId, input: {} });
  const result = useAtomValue(query);
  const canRefreshProviders = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(environmentId),
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "Refresh API credits",
  });
  const [reloadingSecrets, setReloadingSecrets] = useState(false);
  const reloadingRef = useRef(false);
  const now = useUsageNow(useUsageDocumentVisible());
  const rows = AsyncResult.getOrElse(result, () => null);
  const hasSecretOrConfigError =
    rows !== null &&
    rows.some((row) =>
      row.apiAccounts.some(
        (account) =>
          account.credit.enabled !== false && account.credit.configurationError !== undefined,
      ),
    );
  const onRefresh = async () => {
    if (reloadingRef.current) return;
    if (hasSecretOrConfigError && canRefreshProviders) {
      reloadingRef.current = true;
      setReloadingSecrets(true);
      await refreshProviders({ environmentId, input: { reloadSecrets: true } });
      reloadingRef.current = false;
      setReloadingSecrets(false);
    }
    appAtomRegistry.refresh(query);
  };
  return (
    <ApiCreditRows
      environmentId={environmentId}
      label={label}
      rows={rows}
      loading={result.waiting || reloadingSecrets}
      error={result._tag === "Failure"}
      now={now}
      onRefresh={() => void onRefresh()}
    />
  );
}

export function ApiCreditRows({
  environmentId,
  label,
  rows,
  loading,
  error,
  now,
  onRefresh,
}: {
  readonly label: string;
  readonly environmentId?: EnvironmentId;
  readonly rows: ReadonlyArray<ApiCreditUsageRow> | null;
  readonly loading: boolean;
  readonly error: boolean;
  readonly now: number;
  readonly onRefresh: () => void;
}) {
  const summary = rows === null ? null : summarizeApiCredits(rows, now);
  return (
    <section
      aria-label={t("Claude API credits on {environment}", { environment: label })}
      className="space-y-3 py-4"
    >
      <SectionHeader
        title={
          <>
            {t("Claude API credits")} <span className="text-muted-foreground">· {label}</span>
          </>
        }
        meta={
          summary && summary.accounts.length > 0 ? (
            <span className="tabular-nums">
              {[formatApiCreditTotal(summary), formatApiCreditNext(summary, now)]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : undefined
        }
        aside={
          // A disabled button drops keyboard focus, so loading only marks it.
          <Button
            variant="outline"
            size="sm"
            aria-busy={loading}
            aria-disabled={loading}
            onClick={loading ? undefined : onRefresh}
          >
            {t("Refresh credits")}
          </Button>
        }
      />
      {error ? (
        <div role="alert" className="text-sm text-muted-foreground">
          {t("Could not load API credits. Try refreshing.")}
        </div>
      ) : null}
      {summary === null && loading ? (
        <div role="status" aria-label={t("Loading API credits")}>
          <p className="text-sm text-muted-foreground">{t("Loading API credits")}</p>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : null}
      {rows?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t(
            "Add a Claude subscription account in Settings → Providers & models to track its API credits.",
          )}
        </p>
      ) : null}
      {summary && summary.accounts.length > 0 ? (
        <ul className="divide-y rounded-lg border">
          {summary.accounts.map((account) => (
            <ApiCreditAccountRow
              key={account.instanceId}
              environmentId={environmentId}
              account={account}
              now={now}
            />
          ))}
        </ul>
      ) : null}
      {summary && summary.unlinkedPlans.length > 0 ? (
        <details className="rounded-lg border px-4 py-2 text-sm">
          <summary className="cursor-pointer py-1">{formatUnlinkedApiCreditPlans(summary)}</summary>
          <ol className="mt-2 mb-2 list-decimal space-y-2 pl-5 text-muted-foreground">
            {apiCreditClaimSteps(summary).map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </details>
      ) : null}
      {summary && summary.accounts.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t(
            "Spend is estimated from this environment’s recorded usage. Check Anthropic Console for the authoritative balance. CodeShip stops each account at its grant less a 10% safety margin; keep automatic reload off.",
          )}
        </p>
      ) : null}
    </section>
  );
}

function ApiCreditAccountRow({
  account,
  now,
  environmentId,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly account: ApiCreditAccountView;
  readonly now: number;
}) {
  const amount = formatApiCreditAmount(account);
  const tone = account.remainingPercent === null ? null : usageLimitTone(account.remainingPercent);
  return (
    <li className="grid gap-x-4 gap-y-1.5 px-4 py-3 text-sm sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_minmax(0,13rem)] sm:items-center">
      <div className="min-w-0">
        <p className="truncate font-medium">{account.displayName}</p>
        {account.planName !== account.displayName ? (
          <p className="truncate text-xs text-muted-foreground">{account.planName}</p>
        ) : null}
      </div>
      <div
        role="img"
        aria-label={
          account.remainingPercent === null
            ? t("{account}: remaining credit unknown", { account: account.displayName })
            : t("{account}: {percent}% left", {
                account: account.displayName,
                percent: account.remainingPercent,
              })
        }
        className={
          account.remainingPercent === null
            ? "h-2 rounded-full border border-dashed border-muted-foreground/50"
            : "h-2 overflow-hidden rounded-full bg-muted"
        }
      >
        {account.remainingPercent ? (
          <div
            className={
              tone === "error"
                ? "h-full rounded-full bg-error"
                : tone === "warning"
                  ? "h-full rounded-full bg-warning"
                  : "h-full rounded-full bg-primary"
            }
            style={{ width: `${account.remainingPercent}%` }}
          />
        ) : null}
      </div>
      <div className="min-w-0 sm:text-right">
        <p className="tabular-nums">
          {account.state === "spent" ||
          account.state === "expired" ||
          account.state === "charge_stopped" ? (
            <Badge variant="error">{amount}</Badge>
          ) : account.state === "error" ||
            account.state === "unattested" ||
            account.state === "unpriced" ? (
            <Badge variant="warning">{amount}</Badge>
          ) : account.state === "disabled" ? (
            <Badge variant="outline">{amount}</Badge>
          ) : (
            amount
          )}
        </p>
        {(account.state !== "error" && account.state !== "disabled") ||
        Date.parse(account.expiresAt) > now ? (
          <p className="text-xs text-muted-foreground tabular-nums">
            <Tooltip>
              <TooltipTrigger
                render={
                  <time
                    dateTime={account.expiresAt}
                    tabIndex={0}
                    className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  />
                }
              >
                {formatApiCreditExpiry(account.expiresAt, now)}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {new Date(account.expiresAt).toLocaleString(getFormattingLocale())}
              </TooltipPopup>
            </Tooltip>
          </p>
        ) : null}
      </div>
      {account.note ? (
        <p className="text-xs text-muted-foreground sm:col-span-3">{account.note}</p>
      ) : null}
      {environmentId && (account.state === "charge_stopped" || account.state === "unattested") ? (
        <div className="sm:col-span-3">
          <ApiCreditBilling account={account} now={now} environmentId={environmentId} />
        </div>
      ) : null}
    </li>
  );
}
