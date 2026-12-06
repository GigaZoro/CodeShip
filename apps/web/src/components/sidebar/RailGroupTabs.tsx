import { RAIL_PAGES, SIDEBAR_DESTINATIONS } from "@t3tools/shared/navigationDestinations";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { isElectron } from "../../env";
import { usePullRequestsSupported } from "../../state/environments";
import { cn } from "../../lib/utils";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import {
  railGroupOfPath,
  railGroupPageOfPath,
  railGroupPages,
  type RailGroup,
  type RailGroupPage,
} from "./mainAppLocation";

import { t } from "~/i18n";

/** The pages a group offers on this client. */
export function useRailGroupPages(group: RailGroup) {
  const pullRequests = usePullRequestsSupported();
  return railGroupPages(group, { pullRequests, threadPage: isElectron });
}

export function useNavigateToRailPage() {
  const navigate = useNavigate();
  return (page: RailGroupPage) => {
    if (page === "pull-requests") {
      return navigate({ to: RAIL_PAGES[page].to, search: readPullRequestListPreferences() });
    }
    return navigate({ to: RAIL_PAGES[page].to });
  };
}

/**
 * Switches between the pages of the rail group the current page belongs to. Page headers render it;
 * it is empty on every other page. Clicks count under the nav rail so usage counters keep covering
 * these destinations.
 */
export function RailGroupTabs({ className }: { readonly className?: string }) {
  const group = useLocation({ select: (location) => railGroupOfPath(location.pathname) });
  const current = useLocation({
    select: (location) => {
      const owner = railGroupOfPath(location.pathname);
      return owner ? railGroupPageOfPath(owner, location.pathname) : null;
    },
  });
  const pages = useRailGroupPages(group ?? "work");
  const navigateToPage = useNavigateToRailPage();
  if (group === null || pages.length < 2) return null;
  return (
    <nav
      aria-label={t("{group} pages", { group: t(SIDEBAR_DESTINATIONS[group].label) })}
      data-ui-usage-area="nav-rail"
      className={cn("ml-auto flex min-w-0 shrink items-center gap-0.5 overflow-x-auto", className)}
    >
      {pages.map((page) => (
        <button
          key={page}
          type="button"
          data-ui-usage={page}
          aria-current={page === current ? "page" : undefined}
          onClick={() => {
            // The current page keeps its own search, such as Extensions' tab.
            if (page !== current) void navigateToPage(page);
          }}
          className={cn(
            "shrink-0 rounded-md px-2 py-1 text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            page === current
              ? "bg-accent font-medium text-foreground"
              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
          )}
        >
          {t(RAIL_PAGES[page].label)}
        </button>
      ))}
    </nav>
  );
}
