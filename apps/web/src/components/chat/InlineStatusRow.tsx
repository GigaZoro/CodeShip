import type { ComponentProps, ReactNode } from "react";
import { cn } from "~/lib/utils";

export function InlineStatusRow({
  icon,
  children,
  className,
  ...props
}: ComponentProps<"div"> & { icon: ReactNode }) {
  return (
    <div
      data-notice-scope=""
      className={cn(
        "@container/now-line mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-2 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
        "[&_[data-slot=inline-button]]:min-h-6 [&_[data-slot=inline-button]]:min-w-6 [&_[data-slot=inline-button]]:justify-center pointer-coarse:[&_[data-slot=inline-button]]:min-h-11 pointer-coarse:[&_[data-slot=inline-button]]:min-w-11",
        className,
      )}
      {...props}
    >
      <span aria-hidden className="flex h-lh w-3.5 shrink-0 items-center justify-center">
        {icon}
      </span>
      {children}
    </div>
  );
}
