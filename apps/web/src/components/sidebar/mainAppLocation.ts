import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useLocation, useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";

/**
 * Every place the nav rail links to; uiSlotLimits.test.ts caps how many there are. Work and Fleet
 * open grouped pages that switch between their members with tabs (RAIL_GROUP_PAGES).
 */
export const SIDEBAR_NAV_DESTINATIONS = [
  "threads",
  "projects",
  "work",
  "fleet",
  "usage",
  "settings",
] as const;

export type SidebarNavDestination = (typeof SIDEBAR_NAV_DESTINATIONS)[number];

export type RailGroup = Extract<SidebarNavDestination, "work" | "fleet">;

/**
 * The pages behind each grouped rail destination, in tab order, each served at "/<page>". Opening
 * the group lands on its first available page, so the page people act on most comes first.
 */
export const RAIL_GROUP_PAGES = {
  work: [
    "manual-steps",
    "pull-requests",
    "scheduled-tasks",
    "artifacts",
    "extensions",
    "thread-page",
  ],
  fleet: ["monitoring", "machines"],
} as const satisfies Record<RailGroup, ReadonlyArray<string>>;

export type RailGroupPage = (typeof RAIL_GROUP_PAGES)[RailGroup][number];

export const RAIL_GROUPS = Object.keys(RAIL_GROUP_PAGES) as ReadonlyArray<RailGroup>;

/** Pages a group leaves out where they cannot work: pull requests need a forge, ThreadPage needs desktop. */
export function railGroupPages(
  group: RailGroup,
  available: { readonly pullRequests: boolean; readonly threadPage: boolean },
): ReadonlyArray<RailGroupPage> {
  return RAIL_GROUP_PAGES[group].filter(
    (page) =>
      (page !== "pull-requests" || available.pullRequests) &&
      (page !== "thread-page" || available.threadPage),
  );
}

export function railGroupOfPath(pathname: string): RailGroup | null {
  return RAIL_GROUPS.find((group) => railGroupPageOfPath(group, pathname) !== null) ?? null;
}

export function railGroupPageOfPath(group: RailGroup, pathname: string): RailGroupPage | null {
  return RAIL_GROUP_PAGES[group].find((page) => pathname === `/${page}`) ?? null;
}

/** The rail destination a location highlights; Archived and other section pages highlight none. */
export function resolveRailDestination(pathname: string): SidebarNavDestination | null {
  if (pathname === "/projects") return "projects";
  if (pathname === "/usage") return "usage";
  const group = railGroupOfPath(pathname);
  if (group) return group;
  if (isSettingsPage(pathname)) return "settings";
  return isSidebarSectionPage(pathname) ? null : "threads";
}

function isSettingsPage(pathname: string) {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

/** The sidebar rail's sections other than Threads. */
export function isSidebarSectionPage(pathname: string) {
  return (
    pathname === "/projects" ||
    isSidebarUtilityPage(pathname) ||
    pathname === "/artifacts" ||
    pathname === "/extensions" ||
    pathname === "/archived" ||
    pathname === "/scheduled-tasks" ||
    pathname === "/thread-page" ||
    pathname === "/manual-steps" ||
    pathname === "/usage" ||
    pathname === "/monitoring" ||
    pathname === "/machines" ||
    isSettingsPage(pathname)
  );
}

/** What the sidebar shows beside the rail. "none" leaves the sidebar to the rail alone. */
export type SidebarPanel = "threads" | "settings" | "none";

function sidebarPanelFor(pathname: string): SidebarPanel {
  if (isSettingsPage(pathname)) return "settings";
  return isSidebarSectionPage(pathname) ? "none" : "threads";
}

/**
 * Only thread pages list threads beside the rail; Settings lists its sections. Below md
 * the sidebar is a sheet over the page, so it keeps the thread list and Settings keeps
 * its own section nav on the page.
 */
export function useSidebarPanel(): SidebarPanel {
  const panel = useLocation({ select: (location) => sidebarPanelFor(location.pathname) });
  const sidebarIsSheet = useMediaQuery("max-md");
  return sidebarIsSheet ? "threads" : panel;
}

/** Settings and Usage open as modals over the last main-app view. */
export function isAppModalPage(pathname: string) {
  return pathname === "/settings" || pathname.startsWith("/settings/") || pathname === "/usage";
}

function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") ||
    pathname === "/pull-requests" ||
    pathname === "/issues" ||
    pathname === "/workflows"
  );
}

// Pages the root route always renders without the app shell, so they are never
// a page to return to. Other paths seen before auth or on a prompt-link landing
// are still recorded; they are real app URLs, so returning to one is harmless.
const SHELL_LESS_PATHS = new Set(["/pair", "/connect", "/connect-agent", GUEST_PAGE_PATH]);

let mainAppHref: string | null = null;
let appModalReturnHref: string | null = null;
let appModalReturnHistoryIndex: number | null = null;
let initialHistoryIndex = 0;

/** Remembers where Settings, Usage, and the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const record = () => {
    const { pathname } = router.state.location;
    if (isAppModalPage(pathname) || SHELL_LESS_PATHS.has(pathname)) return;
    const href = withoutAssistantCitationHash(router.state.location.href);
    appModalReturnHref = href;
    // Only an entry that is exactly the return location can be stepped back to.
    appModalReturnHistoryIndex =
      href === router.state.location.href ? router.state.location.state.__TSR_index : null;
    if (!isSidebarSectionPage(pathname)) mainAppHref = href;
  };
  record();
  return router.subscribe("onResolved", record);
}

export function readMainAppHref() {
  return mainAppHref ?? "/";
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}

/** Leaves Settings or Usage for the page that opened it. */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const href = appModalReturnHref ?? mainAppHref ?? "/";
    const returnIndex = appModalReturnHistoryIndex ?? 0;
    const steps = router.state.location.state.__TSR_index - returnIndex;
    // Stepping back past this document's first entry reloads the page. Written as a negated
    // comparison so a missing (NaN) history index also falls back to client navigation.
    if (!(returnIndex > initialHistoryIndex && steps > 0)) return navigate({ href, replace: true });
    // Go back to the entry before the return page and push it again: only a push drops the
    // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
    const unsubscribe = router.history.subscribe(() => {
      unsubscribe();
      void navigate({ href });
    });
    router.history.go(-(steps + 1));
  };
}
