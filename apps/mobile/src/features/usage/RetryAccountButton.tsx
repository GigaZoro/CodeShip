import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { describeRetryOutcome } from "@t3tools/client-runtime/usage-holds";
import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { getFormattingLocale, t } from "../../lib/i18n";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type Outcome =
  | {
      readonly ok: true;
      readonly limited: boolean;
      readonly title: string;
      readonly message: string;
    }
  | { readonly ok: false; readonly message: string };

export const formatHoldEnd = (isoDate: string) =>
  new Date(isoDate).toLocaleString(getFormattingLocale(), {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

/** Ends the account's hold so its next turn tries it again, and says whether it can run now. */
export function RetryAccountButton({
  environmentId,
  instanceId,
  threadId,
  resumes = false,
  apiCredit = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  /** The chat it is pressed in, whose allowance of prepaid credits the answer then reflects. */
  readonly threadId?: ThreadId;
  /** The chat is set to resume, so the server continues it once the account has room. */
  readonly resumes?: boolean;
  readonly apiCredit?: boolean;
}) {
  const retryUsageLimit = useAtomCommand(serverEnvironment.retryUsageLimit, {
    reportFailure: false,
  });
  const checkApiCredit = useAtomCommand(serverEnvironment.checkApiCredit, { reportFailure: false });
  const action = apiCredit ? serverEnvironment.checkApiCredit : serverEnvironment.retryUsageLimit;
  const permitted = useAtomValue(action.permissionAtom(environmentId));
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  async function retry() {
    setPending(true);
    setOutcome(null);
    const result = apiCredit
      ? await checkApiCredit({ environmentId, input: { instanceId } })
      : await retryUsageLimit({
          environmentId,
          input: threadId === undefined ? { instanceId } : { instanceId, threadId },
        });
    setPending(false);
    if (result._tag === "Success") {
      const { limited, title, description } = describeRetryOutcome(
        result.value,
        resumes,
        formatHoldEnd,
        apiCredit,
      );
      setOutcome({ ok: true, limited, title, message: description });
      return;
    }
    const cause = squashAtomCommandFailure(result);
    setOutcome({
      ok: false,
      message: cause instanceof Error ? cause.message : t("An error occurred."),
    });
  }
  if (!permitted) return null;
  return (
    <View className="gap-1">
      <Button
        label={
          pending
            ? apiCredit
              ? t("Checking...")
              : t("Saving...")
            : apiCredit
              ? t("Check API credit")
              : t("Try again")
        }
        tone="secondary"
        disabled={pending}
        onPress={() => void retry()}
      />
      {outcome ? (
        <View
          accessible
          accessibilityRole={outcome.ok ? undefined : "alert"}
          accessibilityLiveRegion="polite"
        >
          <Text
            className={
              !outcome.ok
                ? "text-sm font-t3-medium text-destructive"
                : outcome.limited
                  ? "text-sm font-t3-medium text-warning-foreground"
                  : "text-sm font-t3-medium text-foreground"
            }
          >
            {outcome.ok
              ? outcome.title
              : apiCredit
                ? t("Could not confirm API credit")
                : t("Could not release the account")}
          </Text>
          <Text
            className={outcome.ok ? "text-sm text-foreground-muted" : "text-sm text-destructive"}
          >
            {outcome.message}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
