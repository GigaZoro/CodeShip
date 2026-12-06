import type { KeybindingCommand } from "@t3tools/contracts/keybindings";

import { msg, type Message } from "./i18n.ts";

interface NavigationDestination {
  readonly label: Message;
  readonly to: `/${string}`;
  readonly shortcutCommand?: KeybindingCommand;
}

export const SIDEBAR_DESTINATIONS = {
  threads: { label: msg("Threads"), to: "/" },
  projects: { label: msg("Projects"), to: "/projects" },
  work: { label: msg("Work"), to: "/manual-steps" },
  fleet: { label: msg("Fleet"), to: "/monitoring", shortcutCommand: "monitoring.open" },
  usage: { label: msg("Usage"), to: "/usage", shortcutCommand: "usage.open" },
  settings: { label: msg("Settings"), to: "/settings/general" },
} as const satisfies Record<string, NavigationDestination>;

export type SidebarNavDestination = keyof typeof SIDEBAR_DESTINATIONS;
export type RailGroup = Extract<SidebarNavDestination, "work" | "fleet">;
export const SIDEBAR_NAV_DESTINATIONS = Object.keys(
  SIDEBAR_DESTINATIONS,
) as SidebarNavDestination[];

export const RAIL_GROUP_DESTINATIONS = {
  work: {
    "manual-steps": { ...SIDEBAR_DESTINATIONS.work, label: msg("Manual steps") },
    "pull-requests": { label: msg("Pull requests"), to: "/pull-requests" },
    "scheduled-tasks": { label: msg("Scheduled tasks"), to: "/scheduled-tasks" },
    artifacts: { label: msg("Artifacts"), to: "/artifacts" },
    extensions: { label: msg("Extensions"), to: "/extensions" },
    "thread-page": { label: msg("ThreadPage"), to: "/thread-page" },
  },
  fleet: {
    monitoring: { ...SIDEBAR_DESTINATIONS.fleet, label: msg("Monitoring") },
    machines: { label: msg("Machines"), to: "/machines" },
  },
} as const satisfies Record<RailGroup, Record<string, NavigationDestination>>;

export const RAIL_PAGES = { ...RAIL_GROUP_DESTINATIONS.work, ...RAIL_GROUP_DESTINATIONS.fleet };
export type RailGroupPage = keyof typeof RAIL_PAGES;

export const NAVIGATION_DESTINATIONS = { ...SIDEBAR_DESTINATIONS, ...RAIL_PAGES };
export type NavigationDestinationId = keyof typeof NAVIGATION_DESTINATIONS;

export const NAVIGATION_DESTINATION_IDS = Object.keys(
  NAVIGATION_DESTINATIONS,
) as NavigationDestinationId[];

export function navigationShortcutCommand(id: NavigationDestinationId) {
  const destination: NavigationDestination = NAVIGATION_DESTINATIONS[id];
  return destination.shortcutCommand;
}

export function navigationMenuAction(id: NavigationDestinationId) {
  return `go:${id}`;
}
