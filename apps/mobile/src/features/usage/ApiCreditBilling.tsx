import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  type ApiCreditAccountView,
  type SaveApiCreditBilling,
  type PrepareApiCreditBilling,
  apiCreditBillingReview,
  apiCreditBillingAction,
  apiCreditBillingCopy,
} from "@t3tools/shared/apiCredits";
import { useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ScrollView, TextInput, View } from "react-native";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { t } from "../../lib/i18n";

type AccountProps = { readonly account: ApiCreditAccountView; readonly now: number };

export function ApiCreditBilling({
  environmentId,
  account,
  now,
}: AccountProps & { readonly environmentId: EnvironmentId }) {
  const prepare = useAtomCommand(serverEnvironment.prepareApiCreditBilling, {
    reportFailure: false,
  });
  const confirm = useAtomCommand(serverEnvironment.confirmApiCreditBilling, {
    reportFailure: false,
  });
  const lift = useAtomCommand(serverEnvironment.liftApiCreditChargeStop, { reportFailure: false });
  const permission =
    account.state === "charge_stopped"
      ? serverEnvironment.liftApiCreditChargeStop.permissionAtom(environmentId)
      : serverEnvironment.confirmApiCreditBilling.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  if (!allowed) return null;
  const onPrepare: PrepareApiCreditBilling = async (input) => {
    const result = await prepare({ environmentId, input });
    if (result._tag === "Success") return { reviewId: result.value };
    const cause = squashAtomCommandFailure(result);
    return {
      error:
        cause instanceof Error
          ? cause.message
          : t("Could not confirm billing. Refresh credits and try again."),
    };
  };
  const onSave: SaveApiCreditBilling = async (action) => {
    const result =
      action.kind === "lift"
        ? await lift({ environmentId, input: action.input })
        : await confirm({ environmentId, input: action.input });
    if (result._tag === "Success") return null;
    const cause = squashAtomCommandFailure(result);
    return cause instanceof Error
      ? cause.message
      : t("Could not confirm billing. Refresh credits and try again.");
  };
  return (
    <BillingReview
      key={JSON.stringify([
        environmentId,
        account.instanceId,
        account.grantUsd,
        account.cycleEnd,
        account.expiresAt,
        account.chargeStoppedAt,
      ])}
      account={account}
      now={now}
      onPrepare={onPrepare}
      onSave={onSave}
    />
  );
}

export function BillingReview({
  account,
  now,
  onSave,
  onPrepare,
}: AccountProps & {
  readonly onSave: SaveApiCreditBilling;
  readonly onPrepare: PrepareApiCreditBilling;
}) {
  const request = useRef(0);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [expiresUtc, setExpiresUtc] = useState("");
  const [accountName, setAccountName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = apiCreditBillingCopy(account);
  const action = apiCreditBillingAction(
    account,
    { reviewId, confirmed, expiresUtc, accountName },
    now,
  );
  const waiting = reviewId === null && error === null;
  async function begin() {
    const id = ++request.current;
    setOpen(true);
    const result = await onPrepare(apiCreditBillingReview(account));
    if (request.current !== id) return;
    if ("error" in result) setError(result.error);
    else setReviewId(result.reviewId);
  }
  const close = () => {
    request.current++;
    setReviewId(null);
    setOpen(false);
    setConfirmed(false);
    setExpiresUtc("");
    setAccountName("");
    setError(null);
  };
  async function submit() {
    if (!action || pending) return;
    setPending(true);
    const failure = await onSave(action);
    setPending(false);
    if (failure !== null) {
      setReviewId(null);
      setError(failure);
    } else close();
  }
  return (
    <View>
      <Button
        label={t("Review billing")}
        accessibilityLabel={copy.review}
        tone="secondary"
        onPress={() => void begin()}
      />
      {open ? (
        <Sheet title={copy.title} onClose={close} dismissDisabled={pending}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-4 px-5 pt-2 pb-8"
          >
            <Text className="font-t3-semibold">{copy.review}</Text>
            <Text className="text-sm text-foreground-muted">{copy.instructions}</Text>
            <View className="gap-2">
              <Text>{copy.expiry}</Text>
              <TextInput
                accessibilityLabel={copy.expiry}
                value={expiresUtc}
                editable={!!reviewId && !pending}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect={false}
                onChangeText={setExpiresUtc}
                className="min-h-11 rounded-lg border border-border px-3 text-base text-foreground"
              />
              <Text textRole="footnote" className="text-foreground-muted">
                {copy.pattern}
              </Text>
            </View>
            <View className="min-h-11 flex-row items-center gap-3">
              <Text className="flex-1 text-sm">{copy.statement}</Text>
              <ThemedSwitch
                accessibilityLabel={copy.statement}
                value={confirmed}
                onValueChange={setConfirmed}
                disabled={!reviewId || pending}
              />
            </View>
            {copy.lifting ? (
              <View className="gap-2">
                <Text>{copy.typeAccount}</Text>
                <TextInput
                  accessibilityLabel={copy.typeAccount}
                  value={accountName}
                  editable={!!reviewId && !pending}
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect={false}
                  onChangeText={setAccountName}
                  className="min-h-11 rounded-lg border border-border px-3 text-base text-foreground"
                />
              </View>
            ) : null}
            {error ? (
              <Text accessibilityRole="alert" className="text-sm text-destructive">
                {error}
              </Text>
            ) : null}
            <Button
              label={copy.title}
              loading={waiting || pending}
              disabled={!action || pending}
              tone={copy.lifting ? "danger" : "primary"}
              onPress={() => void submit()}
            />
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
