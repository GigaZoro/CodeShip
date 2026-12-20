import {
  NAVIGATION_DESTINATIONS,
  navigationShortcutCommand,
  type GoDestinationId,
} from "@t3tools/shared/navigationDestinations";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  BlocksIcon,
  CalendarClockIcon,
  ChartNoAxesColumnIcon,
  GaugeIcon,
  HandIcon,
  LayoutGridIcon,
  MessagesSquareIcon,
  NotebookPenIcon,
  SettingsIcon,
  ShapesIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { msg, t, type Message } from "~/i18n";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import { readPullRequestListPreferences } from "./pullRequest/pullRequestListPreferences";
import { readMainAppHref } from "./sidebar/mainAppLocation";
import {
  availableGoDestinationIds,
  type NavigationCapabilities,
} from "./sidebar/navigationAvailability";

interface NavigationEntry {
  readonly title: Message;
  readonly icon: ReactNode;
  readonly searchTerms: ReadonlyArray<string>;
}

const NAVIGATION_ENTRIES: Readonly<Record<GoDestinationId, NavigationEntry>> = {
  threads: {
    title: msg("Open threads"),
    icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["threads", "chats", "conversations", "home", "back to threads", "main"],
  },
  projects: {
    title: msg("Open projects"),
    icon: <LayoutGridIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["projects", "overview", "dashboard", "board", "all threads", "manage"],
  },
  "manual-steps": {
    title: msg("Manual steps"),
    icon: <HandIcon className={ITEM_ICON_CLASS} />,
    searchTerms: [
      "manual steps",
      "hands-on",
      "pending",
      "todo",
      "to do",
      "machine inbox",
      "waiting",
    ],
  },
  "pull-requests": {
    title: msg("Open pull requests"),
    icon: <PullRequestGlyph.pullRequest className={ITEM_ICON_CLASS} />,
    searchTerms: [],
  },
  "scheduled-tasks": {
    title: msg("Open scheduled tasks"),
    icon: <CalendarClockIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["scheduled", "tasks", "automations", "recurring", "cron", "webhook"],
  },
  artifacts: {
    title: msg("Open artifacts"),
    icon: <ShapesIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["artifacts", "pages", "visual", "charts", "diagrams", "mockups", "renders"],
  },
  extensions: {
    title: msg("Open extensions"),
    icon: <BlocksIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["extensions", "add-ons", "skills", "plugins", "mcp", "connectors"],
  },
  "thread-page": {
    title: msg("Open ThreadPage"),
    icon: <NotebookPenIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["threadpage", "thread.page", "notes", "notebook", "work log", "decisions"],
  },
  monitoring: {
    title: msg("Open monitoring"),
    icon: <ActivityIcon className={ITEM_ICON_CLASS} />,
    searchTerms: [
      "monitoring",
      "process",
      "slow",
      "weak points",
      "time",
      "where time goes",
      "bottleneck",
      "waste",
      "chats",
    ],
  },
  machines: {
    title: msg("Open machines"),
    icon: <GaugeIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["machines", "resources", "cpu", "ram", "memory", "disk", "swap", "load"],
  },
  usage: {
    title: msg("Open usage"),
    icon: <ChartNoAxesColumnIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["usage", "use", "tokens", "cost", "spend", "limits", "stats", "analytics"],
  },
  settings: {
    title: msg("Open settings"),
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
  },
};

function pullRequestSearchTerms() {
  return [
    ...new Set(
      sourceControlClients.definitions.flatMap((definition) => {
        const shortLabel = definition.changeRequest.shortLabel.toLowerCase();
        return [
          definition.changeRequest.plural,
          `${shortLabel}s`,
          shortLabel,
          ...definition.label.toLowerCase().split(/[^a-z0-9]+/u),
        ].filter(Boolean);
      }),
    ),
    "review",
    "merge",
    "branch",
  ];
}

/**
 * The palette's plain "open this page" rows, one per Go destination the client can open, so the
 * palette lists exactly the pages the rail and the desktop Go menu do.
 */
export function navigationActionItems(
  capabilities: NavigationCapabilities,
  navigate: ReturnType<typeof useNavigate>,
  navigateToMainApp?: () => Promise<unknown> | unknown,
): CommandPaletteActionItem[] {
  return availableGoDestinationIds(capabilities).map((id) => {
    const entry = NAVIGATION_ENTRIES[id];
    const shortcutCommand = navigationShortcutCommand(id);
    return {
      kind: "action",
      value: `action:${id}`,
      searchTerms: id === "pull-requests" ? pullRequestSearchTerms() : entry.searchTerms,
      title: t(entry.title),
      icon: entry.icon,
      ...(shortcutCommand ? { shortcutCommand } : {}),
      run: async () => {
        if (id === "threads") {
          if (navigateToMainApp) {
            await navigateToMainApp();
          } else {
            await navigate({ href: readMainAppHref() });
          }
          return;
        }
        await navigate({
          to: NAVIGATION_DESTINATIONS[id].to,
          ...(id === "pull-requests" ? { search: readPullRequestListPreferences() } : {}),
        });
      },
    } satisfies CommandPaletteActionItem;
  });
}
