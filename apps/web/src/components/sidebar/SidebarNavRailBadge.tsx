import { Badge } from "../ui/badge";

/** Sits beside the rail button, which clips its children. */
export function RailCountBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span aria-hidden className="pointer-events-none absolute -top-1 -right-1">
      <Badge variant="attention" size="sm">
        {count > 99 ? "99+" : count}
      </Badge>
    </span>
  );
}
