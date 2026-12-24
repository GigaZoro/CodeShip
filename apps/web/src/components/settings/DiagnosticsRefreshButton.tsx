import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function DiagnosticsRefreshButton({
  isPending,
  label,
  onClick,
}: {
  isPending: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-disabled={isPending}
          onClick={() => {
            if (!isPending) onClick();
          }}
          aria-label={label}
        >
          <RefreshIcon refreshing={isPending} />
        </Button>
      }
      label={label}
    />
  );
}
