import { describeRetryOutcome } from "@t3tools/client-runtime/usage-holds";
import type { ProviderRetryUsageLimitResult } from "@t3tools/contracts";
import { useState } from "react";

import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { t } from "~/i18n";

/** Ends an account's usage hold so its next turn tries it again, and says whether it can run now. */
export function RetryAccountButton({
  onRetry,
  formatTime,
  variant = "ghost",
  resumes = false,
  apiCredit = false,
  compact = false,
  accountName,
  describedBy,
}: {
  readonly onRetry: () => Promise<ProviderRetryUsageLimitResult>;
  readonly formatTime: (isoDate: string) => string;
  readonly variant?: "ghost" | "outline";
  /** The chat is set to resume, so the server continues it once the account has room. */
  readonly resumes?: boolean;
  readonly apiCredit?: boolean;
  /** Shortens the API-credit label for a narrow row; pair it with accountName, which says what is checked. */
  readonly compact?: boolean;
  /** Names the account in the button's label when several share one list. */
  readonly accountName?: string;
  /** The id of the text that says what the click costs. */
  readonly describedBy?: string;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Button
      size="xs"
      variant={variant}
      disabled={pending}
      {...(describedBy === undefined ? {} : { "aria-describedby": describedBy })}
      {...(accountName === undefined
        ? {}
        : {
            "aria-label": apiCredit
              ? t("Check API credit: {account}", { account: accountName })
              : t("Try again: {account}", { account: accountName }),
          })}
      onClick={() => {
        setPending(true);
        onRetry()
          .then((result) => {
            const outcome = describeRetryOutcome(result, resumes, formatTime);
            toastManager.add({
              type: outcome.limited ? "warning" : "success",
              title: apiCredit ? t("API credit available") : outcome.title,
              description: outcome.description,
            });
          })
          .catch((cause: unknown) =>
            toastManager.add({
              type: "error",
              title: apiCredit
                ? t("Could not confirm API credit")
                : t("Could not release the account"),
              description: cause instanceof Error ? cause.message : t("An error occurred."),
            }),
          )
          .finally(() => setPending(false));
      }}
    >
      {pending
        ? apiCredit
          ? t("Checking...")
          : t("Saving...")
        : apiCredit
          ? compact
            ? t("Check")
            : t("Check API credit")
          : t("Try again")}
    </Button>
  );
}
