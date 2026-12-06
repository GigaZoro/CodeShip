import { t, type Message } from "~/i18n";

import {
  CHECKS_OPTIONS,
  DRAFT_OPTIONS,
  REVIEW_OPTIONS,
  type PullRequestFilterOption,
} from "./PullRequestListFilters";
import { INVOLVEMENT_TABS, STATE_TABS } from "./pullRequestListOptions";
import type {
  PullRequestListPreferencePatch,
  PullRequestListPreferences,
} from "./pullRequestListPreferences";

export interface PullRequestFilterChip {
  readonly key: string;
  readonly label: string;
  /** What the list scope becomes once the chip is removed. */
  readonly remove: PullRequestListPreferencePatch;
}

function optionLabel<Value extends string>(
  options: ReadonlyArray<{ readonly value: Value; readonly label: Message }>,
  value: Value,
): string {
  const option = options.find((candidate) => candidate.value === value);
  return option === undefined ? value : t(option.label);
}

/** The server and project the page is scoped to, by display name; absent while unscoped. */
export interface PullRequestScopeChips {
  readonly serverLabel?: string | undefined;
  readonly projectLabel?: string | undefined;
}

/**
 * One chip per facet that narrows the list away from its defaults, so the narrowing is visible
 * without opening the filters menu. State, involvement and host are facets too: the views do not
 * replace them, they sit on top.
 */
export function pullRequestFilterChips(
  search: Pick<
    PullRequestListPreferences,
    "state" | "involvement" | "host" | "draft" | "review" | "checks" | "author" | "labels"
  >,
  hostOptions: ReadonlyArray<PullRequestFilterOption<string>>,
  scope: PullRequestScopeChips = {},
): ReadonlyArray<PullRequestFilterChip> {
  const chips: PullRequestFilterChip[] = [];
  if (search.state !== "open") {
    chips.push({
      key: "state",
      label: t("State: {value}", { value: optionLabel(STATE_TABS, search.state) }),
      remove: { state: "open" },
    });
  }
  if (search.involvement !== "all") {
    chips.push({
      key: "involvement",
      label: optionLabel(INVOLVEMENT_TABS, search.involvement),
      remove: { involvement: "all" },
    });
  }
  if (search.host !== undefined) {
    chips.push({
      key: "host",
      label: hostOptions.find((option) => option.value === search.host)?.label ?? search.host,
      remove: { host: undefined },
    });
  }
  if (scope.serverLabel !== undefined) {
    chips.push({
      key: "server",
      label: t("Server: {name}", { name: scope.serverLabel }),
      // The project belongs to the server, so dropping the server drops it too.
      remove: { environmentId: undefined, projectId: undefined },
    });
  }
  if (scope.projectLabel !== undefined) {
    chips.push({
      key: "project",
      label: t("Project: {name}", { name: scope.projectLabel }),
      remove: { projectId: undefined },
    });
  }
  if (search.draft !== undefined) {
    chips.push({
      key: "draft",
      label: optionLabel(DRAFT_OPTIONS, search.draft),
      remove: { draft: undefined },
    });
  }
  if (search.review !== undefined) {
    chips.push({
      key: "review",
      label: t("Review: {value}", { value: optionLabel(REVIEW_OPTIONS, search.review) }),
      remove: { review: undefined },
    });
  }
  if (search.checks !== undefined) {
    chips.push({
      key: "checks",
      label: t("Checks: {value}", { value: optionLabel(CHECKS_OPTIONS, search.checks) }),
      remove: { checks: undefined },
    });
  }
  if (search.author !== undefined) {
    chips.push({
      key: "author",
      label: t("Author: {author}", { author: search.author }),
      remove: { author: undefined },
    });
  }
  for (const name of search.labels ?? []) {
    const rest = (search.labels ?? []).filter((label) => label !== name);
    chips.push({
      key: `label:${name}`,
      label: t("Label: {name}", { name }),
      remove: { labels: rest.length > 0 ? rest : undefined },
    });
  }
  return chips;
}
