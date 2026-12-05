import { MonitoringFindingCode, MonitoringThreadKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** What narrows the Monitoring overview. Null leaves that side open. */
export interface TriageFilters {
  readonly project: string | null;
  readonly kind: MonitoringThreadKind | null;
  /** A model name; the empty one is chats that ran none. */
  readonly model: string | null;
  readonly finding: MonitoringFindingCode | null;
}

export const NO_FILTERS: TriageFilters = { project: null, kind: null, model: null, finding: null };

/** Reads every field, so a new filter counts toward "Clear filters" without being listed here. */
export const hasActiveFilters = (filters: TriageFilters) =>
  Object.values(filters).some((value) => value !== null);

export type MonitoringPeriodDays = 7 | 30 | 90;
const DEFAULT_PERIOD_DAYS = 30;

/**
 * The address of `/monitoring`. The overview's period and filters stay in it while a chat is open,
 * so every way back returns to the same triage view.
 */
export interface MonitoringSearch {
  readonly environment?: string;
  readonly thread?: string;
  /** Left out for the default period. */
  readonly days?: Exclude<MonitoringPeriodDays, typeof DEFAULT_PERIOD_DAYS>;
  readonly project?: string;
  readonly kind?: MonitoringThreadKind;
  readonly model?: string;
  readonly finding?: MonitoringFindingCode;
}

const isThreadKind = Schema.is(MonitoringThreadKind);
const isFindingCode = Schema.is(MonitoringFindingCode);

const text = (value: unknown, maxLength: number) =>
  typeof value === "string" && value !== "" ? value.slice(0, maxLength) : undefined;

export function parseMonitoringSearch(raw: Record<string, unknown>): MonitoringSearch {
  const environment = text(raw.environment, 200);
  const thread = text(raw.thread, 200);
  // A project key joins an environment id and a project id.
  const project = text(raw.project, 500);
  return {
    ...(environment === undefined ? {} : { environment }),
    ...(thread === undefined ? {} : { thread }),
    ...(raw.days === 7 || raw.days === 90 ? { days: raw.days } : {}),
    ...(project === undefined ? {} : { project }),
    ...(isThreadKind(raw.kind) ? { kind: raw.kind } : {}),
    ...(typeof raw.model === "string" ? { model: raw.model.slice(0, 200) } : {}),
    ...(isFindingCode(raw.finding) ? { finding: raw.finding } : {}),
  };
}

export const periodDaysOf = (search: MonitoringSearch): MonitoringPeriodDays =>
  search.days ?? DEFAULT_PERIOD_DAYS;

export const filtersOf = (search: MonitoringSearch): TriageFilters => ({
  project: search.project ?? null,
  kind: search.kind ?? null,
  model: search.model ?? null,
  finding: search.finding ?? null,
});

/** The overview's address for a period and filters. */
export const overviewSearchFor = (
  days: MonitoringPeriodDays,
  { project, kind, model, finding }: TriageFilters,
): MonitoringSearch => ({
  ...(days === DEFAULT_PERIOD_DAYS ? {} : { days }),
  ...(project === null ? {} : { project }),
  ...(kind === null ? {} : { kind }),
  ...(model === null ? {} : { model }),
  ...(finding === null ? {} : { finding }),
});

// Router updaters receive every route's search, so these read this route's own out of it.

/** Opens one chat's analysis on top of the current overview. */
export const openChatSearch =
  (environment: string, thread: string) =>
  (search: Record<string, unknown>): MonitoringSearch => ({
    ...parseMonitoringSearch(search),
    environment,
    thread,
  });

/** Back from a chat's analysis to the overview it was opened from. */
export const closeChatSearch = (search: Record<string, unknown>): MonitoringSearch => {
  const { environment: _environment, thread: _thread, ...overview } = parseMonitoringSearch(search);
  return overview;
};
