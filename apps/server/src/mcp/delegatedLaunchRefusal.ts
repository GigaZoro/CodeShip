import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpKnownIncident,
} from "@t3tools/contracts/orchestratorMcp";

/** How long a delegation waits for the child's session to open before it answers `pending`. */
export const LAUNCH_REFUSAL_WAIT_MS = 5_000;

export interface LaunchRefusal {
  readonly model: string | undefined;
  readonly option: string;
  readonly value: string;
}

// The providers word a refused option as "model <slug> does not support <option>=<value>".
const REFUSED_OPTION = /(?:model\s+(\S+)\s+)?does not support\s+([A-Za-z][\w.-]*)=([^\s,;]+)/i;

/** The refused option a failed child's text names, or undefined for any other failure. */
export function parseLaunchRefusal(text: string | null | undefined): LaunchRefusal | undefined {
  const match = text === null || text === undefined ? null : REFUSED_OPTION.exec(text);
  if (match === null) return undefined;
  return {
    model: match[1],
    option: match[2]!,
    value: match[3]!.replace(/[.)\]]+$/, ""),
  };
}

interface KnownIncidentEntry {
  readonly item: number;
  readonly since: string;
  /** Sightings before this process started counting. */
  readonly seenBefore: number;
  readonly model: string;
  readonly option: string;
  readonly values: ReadonlyArray<string>;
  readonly workaround: string;
  /** A hint outlives its cause, so each entry says when it stops being offered. */
  readonly expiresAt: string;
}

/** Open work items that already track a refused option. Remove an entry when its item closes. */
const KNOWN_INCIDENTS: ReadonlyArray<KnownIncidentEntry> = [
  {
    item: 9409,
    since: "2026-12-02",
    seenBefore: 4,
    model: "gpt-6.2-astra",
    option: "reasoningEffort",
    values: ["ultra", "max"],
    workaround: "use reasoningEffort=high",
    expiresAt: "2026-12-16",
  },
];

export function knownIncidentFor(
  refusal: LaunchRefusal,
  seenSince: number,
  nowMs: number,
  incidents: ReadonlyArray<KnownIncidentEntry> = KNOWN_INCIDENTS,
): OrchestratorMcpKnownIncident | undefined {
  const entry = incidents.find(
    (candidate) =>
      candidate.option === refusal.option &&
      candidate.values.includes(refusal.value) &&
      (refusal.model === undefined || candidate.model === refusal.model),
  );
  if (entry === undefined) return undefined;
  const live = nowMs < Date.parse(entry.expiresAt);
  return {
    item: entry.item,
    seenCount: entry.seenBefore + seenSince,
    since: entry.since,
    ...(live ? { workaround: entry.workaround, expiresAt: entry.expiresAt } : {}),
  };
}

/** The one-line form the child's failure text carries; built only from the allow-listed fields. */
export function formatKnownIncident(incident: OrchestratorMcpKnownIncident): string {
  const hint =
    incident.workaround === undefined
      ? ""
      : `; workaround: ${incident.workaround} (until ${incident.expiresAt})`;
  return `Known incident AB#${incident.item}, seen ${incident.seenCount} times since ${incident.since}${hint}`;
}

export function launchRefusalFailure(input: {
  readonly refusal: LaunchRefusal;
  readonly effectiveOptions: ReadonlyArray<ProviderOptionSelection>;
  readonly knownIncident: OrchestratorMcpKnownIncident | undefined;
}): OrchestratorMcpFailure {
  const { refusal, knownIncident } = input;
  return new OrchestratorMcpFailure({
    code: "option_unsupported",
    message: `The provider refused ${refusal.option}=${refusal.value}${
      refusal.model === undefined ? "" : ` for model ${refusal.model}`
    }; the task was not started. Do not retry the same value.${
      knownIncident === undefined ? "" : ` ${formatKnownIncident(knownIncident)}.`
    }`,
    option: refusal.option,
    value: refusal.value,
    effectiveOptions: input.effectiveOptions,
    ...(knownIncident === undefined ? {} : { knownIncident }),
  });
}
