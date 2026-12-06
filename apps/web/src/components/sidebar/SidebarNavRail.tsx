import { SIDEBAR_DESTINATIONS } from "@t3tools/shared/navigationDestinations";
import { useAtomValue } from "@effect/atom-react";
import {
  ActivityIcon,
  ChartNoAxesColumnIcon,
  LayoutGridIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  SettingsIcon,
} from "lucide-react";
import { collectLimitPools, nearLimitWindow } from "@t3tools/shared/usageLimits";
import { memo, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { useUsageLimitNow } from "../../hooks/useUsageNow";
import { shortcutLabelForCommand } from "../../keybindings";
import { MachineRows } from "../machines/MachineRows";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { THREAD_SIDEBAR_NAV_RAIL_WIDTH } from "../threadSidebarWidth";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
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
import { useNavigateToRailPage } from "./RailGroupTabs";
import { SidebarMachinesLink } from "./SidebarMachinesLink";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { SidebarNavRailProblemsItem } from "./SidebarNavRailProblems";
import { useSidebarMachines } from "./useSidebarMachines";
import { useThreadsRailBadge } from "./useSidebarNavRailBadges";

import { t } from "~/i18n";
function SidebarNavRailItem({
  destination,
  icon,
  label,
  badge,
  isActive,
  onClick,
}: {
  destination: SidebarNavDestination;
  icon: ReactNode;
  label: string;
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
        <TooltipPopup side="right">{label}</TooltipPopup>
      </Tooltip>
      {badge}
    </SidebarMenuItem>
  );
}

/**
 * A rail item whose click, tap or Enter opens a glance with the way to its pages. Hover and
 * keyboard focus show one line of text.
 */
function SidebarNavRailGlanceItem({
  destination,
  icon,
  label,
  tooltip,
  isActive,
  title,
  renderActions,
  children,
}: {
  destination: SidebarNavDestination;
  icon: ReactNode;
  label: string;
  tooltip: string;
  isActive: boolean;
  title: string;
  renderActions: (close: () => void) => ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <SidebarMenuItem>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip disabled={open}>
          <TooltipTrigger
            render={
              <PopoverTrigger
                render={
                  <SidebarMenuButton
                    data-ui-usage={destination}
                    aria-label={label}
                    aria-current={isActive ? "page" : undefined}
                    isActive={isActive}
                    size="icon"
                  />
                }
              />
            }
          >
            {icon}
          </TooltipTrigger>
          <TooltipPopup side="right">{tooltip}</TooltipPopup>
        </Tooltip>
        <PopoverPopup side="right" align="end" width="lg">
          <div className="flex flex-col gap-3">
            <PopoverTitle>{title}</PopoverTitle>
            {children}
            <div
              data-ui-usage-area="nav-rail"
              className="flex flex-wrap justify-end gap-2 border-t border-border/60 pt-3"
            >
              {renderActions(() => setOpen(false))}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

/**
 * Rings the limit closest to running out once it nears its limit; its glance summarizes every
 * provider and opens Usage.
 */
export function SidebarNavRailUsageItem({
  isActive,
  onOpenUsage,
}: {
  isActive: boolean;
  onOpenUsage: () => void;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, SIDEBAR_DESTINATIONS.usage.shortcutCommand);
  const accounts = useLimitAccounts();
  const now = useUsageLimitNow(undefined, false);
  const tightest = nearLimitWindow(collectLimitPools(accounts, now), now);
  const label = tightest
    ? t("Usage: {pool} {window} {percent}% left", {
        pool: limitPoolLabel(tightest.pool),
        window: limitWindowLabel(tightest.pool, tightest.window),
        percent: tightest.window.remainingPercent,
      })
    : t(SIDEBAR_DESTINATIONS.usage.label);
  return (
    <SidebarNavRailGlanceItem
      destination="usage"
      icon={
        tightest ? (
          <ProgressRing
            value={tightest.window.usedPercent}
            tone={limitTone(tightest.window.remainingPercent)}
            className="size-4"
          />
        ) : (
          <ChartNoAxesColumnIcon />
        )
      }
      label={label}
      tooltip={!tightest && shortcut ? t("Usage ({shortcut})", { shortcut }) : label}
      isActive={isActive}
      title={t("Usage limits")}
      renderActions={(close) => (
        <Button
          data-ui-usage="open-usage"
          size="xs"
          variant="outline"
          onClick={() => {
            close();
            onOpenUsage();
          }}
        >
          {t("Open Usage")}
        </Button>
      )}
    >
      <UsageLimitsGlance accounts={accounts} />
    </SidebarNavRailGlanceItem>
  );
}

/** Mounted only while the Fleet glance is open, so the closed rail does not follow machines. */
function FleetMachineRows() {
  const machines = useSidebarMachines();
  return <MachineRows machines={machines} />;
}

/** Its glance reads each machine, and opens the group's pages. */
export function SidebarNavRailFleetItem({
  isActive,
  onOpenMonitoring,
}: {
  isActive: boolean;
  onOpenMonitoring: () => void;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, SIDEBAR_DESTINATIONS.fleet.shortcutCommand);
  return (
    <SidebarNavRailGlanceItem
      destination="fleet"
      icon={<ActivityIcon />}
      label={t(SIDEBAR_DESTINATIONS.fleet.label)}
      tooltip={
        shortcut ? t("Fleet ({shortcut})", { shortcut }) : t(SIDEBAR_DESTINATIONS.fleet.label)
      }
      isActive={isActive}
      title={t("Machines")}
      renderActions={(close) => (
        <>
          <Button
            data-ui-usage="open-monitoring"
            size="xs"
            variant="outline"
            onClick={() => {
              close();
              onOpenMonitoring();
            }}
          >
            {t("Open Monitoring")}
          </Button>
          <SidebarMachinesLink onFollow={close} />
        </>
      )}
    >
      <FleetMachineRows />
    </SidebarNavRailGlanceItem>
  );
}

/** The app's top-level places, beside the thread list. */
export const SidebarNavRail = memo(function SidebarNavRail() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebar();
  const navigateToRailPage = useNavigateToRailPage();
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
          label={t(SIDEBAR_DESTINATIONS.projects.label)}
          isActive={active === "projects"}
          onClick={go(() => navigate({ to: SIDEBAR_DESTINATIONS.projects.to }))}
        />
        <SidebarNavRailItem
          destination="work"
          icon={<ListChecksIcon />}
          label={t(SIDEBAR_DESTINATIONS.work.label)}
          isActive={active === "work"}
          onClick={go(() => navigate({ to: SIDEBAR_DESTINATIONS.work.to }))}
        />
      </SidebarMenu>
      <SidebarMenu className="items-center">
        <SidebarNavRailProblemsItem go={go} />
        <SidebarUpdatePill />
        <SidebarNavRailFleetItem
          isActive={active === "fleet"}
          onOpenMonitoring={go(() => navigateToRailPage("monitoring"))}
        />
        <SidebarNavRailUsageItem
          isActive={active === "usage"}
          onOpenUsage={go(() => navigate({ to: SIDEBAR_DESTINATIONS.usage.to }))}
        />
        <SidebarNavRailItem
          destination="settings"
          icon={<SettingsIcon />}
          label={t(SIDEBAR_DESTINATIONS.settings.label)}
          isActive={active === "settings"}
          onClick={go(() => navigate({ to: SIDEBAR_DESTINATIONS.settings.to }))}
        />
      </SidebarMenu>
    </nav>
  );
});
