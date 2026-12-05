import {
  EnvironmentId,
  MonitoringFindingCode,
  MonitoringThreadKind,
  ThreadId,
} from "@t3tools/contracts";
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
  readonly environment?: EnvironmentId;
  readonly thread?: ThreadId;
  /** Left out for the default period. */
  readonly days?: Exclude<MonitoringPeriodDays, typeof DEFAULT_PERIOD_DAYS>;
  readonly project?: string;
  readonly kind?: MonitoringThreadKind;
  readonly model?: string;
  readonly finding?: MonitoringFindingCode;
}

const isEnvironmentId = Schema.is(EnvironmentId);
const isThreadId = Schema.is(ThreadId);
const isThreadKind = Schema.is(MonitoringThreadKind);
const isFindingCode = Schema.is(MonitoringFindingCode);

/** Keeps each name whole, since a shortened one would select something else. */
export function parseMonitoringSearch(raw: Record<string, unknown>): MonitoringSearch {
  const { environment, thread, days, project, kind, model, finding } = raw;
  return {
    ...(isEnvironmentId(environment) ? { environment } : {}),
    ...(isThreadId(thread) ? { thread } : {}),
    ...(days === 7 || days === 90 ? { days } : {}),
    ...(typeof project === "string" && project !== "" ? { project } : {}),
    ...(isThreadKind(kind) ? { kind } : {}),
    ...(typeof model === "string" ? { model } : {}),
    ...(isFindingCode(finding) ? { finding } : {}),
  };
}

/** The chat whose analysis is open on top of the overview. Naming one takes both ids. */
export const openChatOf = ({ environment, thread }: MonitoringSearch) =>
  environment === undefined || thread === undefined
    ? null
    : { environmentId: environment, threadId: thread };

export const periodDaysOf = (search: MonitoringSearch): MonitoringPeriodDays =>
  search.days ?? DEFAULT_PERIOD_DAYS;

export const filtersOf = (search: MonitoringSearch): TriageFilters => ({
  project: search.project ?? null,
  kind: search.kind ?? null,
  model: search.model ?? null,
  finding: search.finding ?? null,
});

/** The address for a period and filters; a chat open on top of the overview stays open. */
export const overviewSearchFor = (
  { environment, thread }: MonitoringSearch,
  days: MonitoringPeriodDays,
  { project, kind, model, finding }: TriageFilters,
): MonitoringSearch => ({
  ...(environment === undefined ? {} : { environment }),
  ...(thread === undefined ? {} : { thread }),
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
  (search: Record<string, unknown>): MonitoringSearch =>
    parseMonitoringSearch({ ...search, environment, thread });

/** Back from a chat's analysis to the overview it was opened from. */
export const closeChatSearch = (search: Record<string, unknown>): MonitoringSearch => {
  const { environment: _environment, thread: _thread, ...overview } = parseMonitoringSearch(search);
  return overview;
};
