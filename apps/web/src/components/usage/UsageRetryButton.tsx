import { t } from "~/i18n";
import { Button } from "../ui/button";
import { keepFocusOnRemoval } from "./keepFocusOnRemoval";

/** Usage's Retry. When success removes it, focus goes to its section heading or the Usage region. */
export function UsageRetryButton({
  pending,
  onRetry,
}: {
  readonly pending: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <Button
      size="xs"
      variant="outline"
      ref={keepFocusOnRemoval}
      pending={pending}
      onClick={onRetry}
    >
      {t("Retry")}
    </Button>
  );
}
