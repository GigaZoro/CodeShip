import { useAtomValue } from "@effect/atom-react";
import {
  ActivityIcon,
  ChartNoAxesColumnIcon,
  LayoutGridIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  SettingsIcon,
} from "lucide-react";
import {
  collectLimitPools,
  nearLimitWindow,
  tightestLimitWindow,
} from "@t3tools/shared/usageLimits";
import { memo, type ReactNode } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { useUsageLimitNow } from "../../hooks/useUsageNow";
import { shortcutLabelForCommand } from "../../keybindings";
import { MachinesGlance } from "../machines/MachineResources";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { THREAD_SIDEBAR_NAV_RAIL_WIDTH } from "../threadSidebarWidth";
import { ProgressRing } from "../ui/progress-ring";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  limitPoolLabel,
  limitTone,
  limitWindowLabel,
  UsageLimitsGlance,
  useLimitAccounts,
} from "../usage/UsageLimitsGlance";
import {
  resolveRailDestination,
  type SidebarNavDestination,
  useNavigateToMainApp,
} from "./mainAppLocation";
import { useNavigateToRailPage, useRailGroupPages } from "./RailGroupTabs";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { SidebarNavRailProblemsItem } from "./SidebarNavRailProblems";
import { useSidebarMachines } from "./useSidebarMachines";
import { useThreadsRailBadge } from "./useSidebarNavRailBadges";

import { t } from "~/i18n";
function SidebarNavRailItem({
  destination,
  icon,
  label,
  tooltip = label,
  badge,
  isActive,
  onClick,
}: {
  destination: SidebarNavDestination;
  icon: ReactNode;
  label: string;
  tooltip?: ReactNode;
  badge?: ReactNode;
  isActive: boolean;
  onClick: () => void;
}) {
  return (
    <SidebarMenuItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              data-ui-usage={destination}
              aria-label={label}
              aria-current={isActive ? "page" : undefined}
              isActive={isActive}
              onClick={onClick}
              size="icon"
            >
              {icon}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="right">{tooltip}</TooltipPopup>
      </Tooltip>
      {badge}
    </SidebarMenuItem>
  );
}

/**
 * Rings the limit closest to running out once it nears its limit; hover summarizes every
 * provider, click opens Usage.
 */
export function SidebarNavRailUsageItem({
  isActive,
  onClick,
}: {
  isActive: boolean;
  onClick: () => void;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, "usage.open");
  const accounts = useLimitAccounts();
  const now = useUsageLimitNow(undefined, false);
  const pools = collectLimitPools(accounts, now);
  const tightest = nearLimitWindow(pools, now);
  if (!tightest) {
    return (
      <SidebarNavRailItem
        destination="usage"
        icon={<ChartNoAxesColumnIcon />}
        label={t("Usage")}
        tooltip={
          tightestLimitWindow(pools, now) ? (
            <UsageLimitsGlance accounts={accounts} shortcut={shortcut} />
          ) : shortcut ? (
            t("Usage ({shortcut})", { shortcut })
          ) : (
            t("Usage")
          )
        }
        isActive={isActive}
        onClick={onClick}
      />
    );
  }
  const { pool, window } = tightest;
  return (
    <SidebarNavRailItem
      destination="usage"
      icon={
        <ProgressRing
          value={window.usedPercent}
          tone={limitTone(window.remainingPercent)}
          className="size-4"
        />
      }
      label={t("Usage: {pool} {window} {percent}% left", {
        pool: limitPoolLabel(pool),
        window: limitWindowLabel(pool, window),
        percent: window.remainingPercent,
      })}
      tooltip={<UsageLimitsGlance accounts={accounts} shortcut={shortcut} />}
      isActive={isActive}
      onClick={onClick}
    />
  );
}

/** Hover reads each machine's CPU, memory and disk; click opens the group's first page, Monitoring. */
function SidebarNavRailFleetItem({
  isActive,
  onClick,
}: {
  isActive: boolean;
  onClick: () => void;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, "monitoring.open");
  const machines = useSidebarMachines();
  return (
    <SidebarNavRailItem
      destination="fleet"
      icon={<ActivityIcon />}
      label={t("Fleet")}
      tooltip={
        <div className="flex flex-col gap-1">
          <span>{shortcut ? t("Fleet ({shortcut})", { shortcut }) : t("Fleet")}</span>
          {machines.length > 0 ? <MachinesGlance machines={machines} /> : null}
        </div>
      }
      isActive={isActive}
      onClick={onClick}
    />
  );
}

/** The app's top-level places, beside the thread list. */
export const SidebarNavRail = memo(function SidebarNavRail() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebar();
  const navigateToRailPage = useNavigateToRailPage();
  const workPages = useRailGroupPages("work");
  const active = useLocation({ select: (location) => resolveRailDestination(location.pathname) });
  const threads = useThreadsRailBadge();
  const go = (destination: () => unknown) => () => {
    if (isMobile) setOpenMobile(false);
    void destination();
  };

  return (
    <nav
      data-ui-usage-area="nav-rail"
      aria-label={t("Sections")}
      data-slot="sidebar-nav-rail"
      className="flex shrink-0 flex-col items-center justify-between border-r border-sidebar-border pt-2 pb-1"
      style={{ width: THREAD_SIDEBAR_NAV_RAIL_WIDTH }}
    >
      <SidebarMenu className="items-center">
        <SidebarNavRailItem
          destination="threads"
          icon={<MessagesSquareIcon />}
          label={threads.label}
          badge={threads.badge}
          isActive={active === "threads"}
          onClick={go(navigateToMainApp)}
        />
        <SidebarNavRailItem
          destination="projects"
          icon={<LayoutGridIcon />}
          label={t("Projects")}
          isActive={active === "projects"}
          onClick={go(() => navigate({ to: "/projects" }))}
        />
        <SidebarNavRailItem
          destination="work"
          icon={<ListChecksIcon />}
          label={t("Work")}
          isActive={active === "work"}
          onClick={go(() => navigateToRailPage(workPages[0] ?? "manual-steps"))}
        />
      </SidebarMenu>
      <SidebarMenu className="items-center">
        <SidebarNavRailProblemsItem go={go} />
        <SidebarUpdatePill />
        <SidebarNavRailFleetItem
          isActive={active === "fleet"}
          onClick={go(() => navigateToRailPage("monitoring"))}
        />
        <SidebarNavRailUsageItem
          isActive={active === "usage"}
          onClick={go(() => navigate({ to: "/usage" }))}
        />
        <SidebarNavRailItem
          destination="settings"
          icon={<SettingsIcon />}
          label={t("Settings")}
          isActive={active === "settings"}
          onClick={go(() => navigate({ to: "/settings/general" }))}
        />
      </SidebarMenu>
    </nav>
  );
});
