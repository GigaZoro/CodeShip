import { useAtomValue } from "@effect/atom-react";
import { ApiCreditBilling } from "./ApiCreditBilling";
import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import {
  apiCreditClaimSteps,
  type ApiCreditAccountView,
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
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SettingsSection } from "../settings/components/SettingsSection";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { t } from "../../lib/i18n";

export function ApiCredits({
  environmentId,
  label,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly now: number;
}) {
  const query = serverEnvironment.apiCreditUsage({ environmentId, input: {} });
  const result = useAtomValue(query);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });
  const [reloadingSecrets, setReloadingSecrets] = useState(false);
  const reloadingRef = useRef(false);
  const rows = AsyncResult.getOrElse(result, () => null);
  const summary = rows === null ? null : summarizeApiCredits(rows, now);
  const [showSteps, setShowSteps] = useState(false);
  const next = summary ? formatApiCreditNext(summary, now) : null;
  const hasSecretOrConfigError =
    summary !== null && summary.accounts.some((account) => account.state === "error");
  const handleRefresh = async () => {
    if (reloadingRef.current) return;
    if (
      hasSecretOrConfigError &&
      serverEnvironment.refreshProviders !== undefined &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      reloadingRef.current = true;
      setReloadingSecrets(true);
      await refreshProviders({ environmentId, input: { reloadSecrets: true } });
      reloadingRef.current = false;
      setReloadingSecrets(false);
    }
    appAtomRegistry.refresh(query);
  };
  return (
    <SettingsSection title={t("Claude API credits")} footer={label}>
      <View className="gap-4 p-4">
        {summary && summary.accounts.length > 0 ? (
          <View className="gap-0.5">
            <Text className="font-t3-semibold tabular-nums">{formatApiCreditTotal(summary)}</Text>
            {next ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {next}
              </Text>
            ) : null}
          </View>
        ) : null}
        {result._tag === "Failure" ? (
          <Text accessibilityRole="alert">{t("Could not load API credits. Try refreshing.")}</Text>
        ) : null}
        {result.waiting && rows === null ? (
          <AppActivityIndicator accessibilityLabel={t("Loading API credits")} />
        ) : null}
        {rows?.length === 0 ? (
          <Text>
            {t(
              "Add a Claude subscription account in Settings → Providers & models to track its API credits.",
            )}
          </Text>
        ) : null}
        {summary?.accounts.map((account) => (
          <ApiCreditAccountRow
            key={account.instanceId}
            environmentId={environmentId}
            account={account}
            now={now}
          />
        ))}
        {summary && summary.unlinkedPlans.length > 0 ? (
          <View className="gap-1">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showSteps }}
              className="min-h-11 flex-row items-center gap-3"
              onPress={() => setShowSteps(!showSteps)}
            >
              <Text className="min-w-0 flex-1">{formatUnlinkedApiCreditPlans(summary)}</Text>
              <SymbolView
                name={showSteps ? "chevron.up" : "chevron.down"}
                size={12}
                tintColorClassName="accent-icon-muted"
              />
            </Pressable>
            {showSteps
              ? apiCreditClaimSteps(summary).map((step, index) => (
                  <Text key={step} textRole="footnote" className="text-foreground-muted">
                    {`${index + 1}. ${step}`}
                  </Text>
                ))
              : null}
          </View>
        ) : null}
        {summary && summary.accounts.length > 0 ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {t(
              "Spend is estimated from this environment’s recorded usage. Check Anthropic Console for the authoritative balance. CodeShip stops each account at its grant less a 10% safety margin; keep automatic reload off.",
            )}
          </Text>
        ) : null}
        <Button
          label={t("Refresh credits")}
          tone="secondary"
          disabled={result.waiting || reloadingSecrets}
          onPress={() => void handleRefresh()}
        />
      </View>
    </SettingsSection>
  );
}

function ApiCreditAccountRow({
  account,
  now,
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: ApiCreditAccountView;
  readonly now: number;
}) {
  const amount = formatApiCreditAmount(account);
  const percent = account.remainingPercent ?? 0;
  const tone = account.remainingPercent === null ? null : usageLimitTone(account.remainingPercent);
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="shrink text-sm text-foreground" numberOfLines={1}>
          {account.displayName}
        </Text>
        <Text
          className={
            account.state === "spent" ||
            account.state === "expired" ||
            account.state === "charge_stopped"
              ? "text-sm font-t3-medium tabular-nums text-danger-foreground"
              : account.state === "error" ||
                  account.state === "unattested" ||
                  account.state === "unpriced"
                ? "text-sm font-t3-medium tabular-nums text-warning-foreground"
                : account.state === "disabled"
                  ? "text-sm font-t3-medium tabular-nums text-foreground-muted"
                  : "text-sm font-t3-medium tabular-nums text-foreground"
          }
        >
          {amount}
        </Text>
      </View>
      <View
        accessible
        accessibilityLabel={
          account.remainingPercent === null
            ? t("{account}: remaining credit unknown", { account: account.displayName })
            : t("{account}: {percent}% left", {
                account: account.displayName,
                percent: account.remainingPercent,
              })
        }
        className={
          account.remainingPercent === null
            ? "h-1.5 flex-row rounded-full border border-dashed border-border"
            : "h-1.5 flex-row overflow-hidden rounded-full bg-subtle"
        }
      >
        <View
          className={
            tone === "error"
              ? "h-full rounded-full bg-red-500"
              : tone === "warning"
                ? "h-full rounded-full bg-amber-500"
                : "h-full rounded-full bg-foreground"
          }
          style={{ flex: percent }}
        />
        <View style={{ flex: 100 - percent }} />
      </View>
      <View className="flex-row justify-between gap-3">
        <Text className="shrink text-xs text-foreground-tertiary" numberOfLines={1}>
          {account.planName === account.displayName ? t("Included API credits") : account.planName}
        </Text>
        {(account.state !== "error" && account.state !== "disabled") ||
        Date.parse(account.expiresAt) > now ? (
          <Text className="text-xs tabular-nums text-foreground-tertiary">
            {formatApiCreditExpiry(account.expiresAt, now)}
          </Text>
        ) : null}
      </View>
      {account.note ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {account.note}
        </Text>
      ) : null}
      {account.state === "charge_stopped" || account.state === "unattested" ? (
        <ApiCreditBilling account={account} now={now} environmentId={environmentId} />
      ) : null}
    </View>
  );
}
