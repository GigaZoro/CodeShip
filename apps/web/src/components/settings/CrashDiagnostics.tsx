import type { EnvironmentId, ServerCrashIncident } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";

import { t } from "~/i18n";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { RelativeTime } from "../RelativeTime";
import { crashIncidentTitle } from "./CrashDiagnostics.logic";
import { DiagnosticsRefreshButton } from "./DiagnosticsRefreshButton";
import { formatDiagnosticsDuration } from "./DiagnosticsSettings.logic";
import { SettingsSection } from "./settingsLayout";

const INCIDENT_LIMIT = 5;

function incidentDetail(incident: ServerCrashIncident) {
  const { signal, exitCode, stalledAtExit, durationMs, anonBytes, fileBytes, slabBytes } = incident;
  const { securityKill } = incident;
  return [
    securityKill === undefined ? null : t("Stopped by {name}", { name: securityKill.agent }),
    signal === undefined ? null : t("Ended by {signal}", { signal }),
    signal === undefined && exitCode !== undefined && incident.reason === "crash"
      ? t("Exited with code {code}", { code: exitCode })
      : null,
    stalledAtExit ? t("Was frozen when it stopped") : null,
    incident.type === "scope_exit" && durationMs !== undefined
      ? t("Ran for {duration}", { duration: formatDiagnosticsDuration(durationMs) })
      : null,
    anonBytes === undefined ? null : t("Processes held {bytes}", { bytes: formatBytes(anonBytes) }),
    fileBytes === undefined ? null : t("File cache {bytes}", { bytes: formatBytes(fileBytes) }),
    slabBytes === undefined ? null : t("Kernel cache {bytes}", { bytes: formatBytes(slabBytes) }),
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/** The newest events that can explain a server crash, hang or dropped connection. */
export function CrashDiagnostics({ environmentId }: { environmentId: EnvironmentId | null }) {
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.crashSummary({ environmentId, input: { limit: INCIDENT_LIMIT } }),
  );
  const incidents = data?.incidents ?? [];
  const keyCounts = new Map<string, number>();
  const incidentRows = incidents.map((incident) => {
    const baseKey = `${incident.at}-${incident.type}-${incident.reason ?? ""}-${incident.subject ?? ""}-${incident.signal ?? ""}`;
    const occurrence = keyCounts.get(baseKey) ?? 0;
    keyCounts.set(baseKey, occurrence + 1);
    return { incident, key: occurrence === 0 ? baseKey : `${baseKey}-${occurrence}` };
  });

  return (
    <SettingsSection
      id="why-did-it-die"
      title={t("Why did it die?")}
      headerAction={
        <DiagnosticsRefreshButton
          isPending={isPending}
          label={t("Refresh incidents")}
          onClick={refresh}
        />
      }
    >
      {error ? (
        <p className="px-4 py-3 text-xs text-destructive-foreground sm:px-5">{error}</p>
      ) : null}
      {incidentRows.length > 0 ? (
        <ul className="divide-y divide-border/60">
          {incidentRows.map(({ incident, key }) => {
            const detail = incidentDetail(incident);
            return (
              <li
                key={key}
                className="flex items-start justify-between gap-3 px-4 py-3 text-xs sm:px-5"
              >
                <div className="min-w-0">
                  <div className="font-medium text-foreground">{crashIncidentTitle(incident)}</div>
                  {detail ? <div className="mt-0.5 text-muted-foreground">{detail}</div> : null}
                </div>
                <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                  <RelativeTime timestamp={incident.at} />
                </span>
              </li>
            );
          })}
        </ul>
      ) : error ? null : (
        <p className="px-4 py-3 text-xs text-muted-foreground sm:px-5">
          {isPending ? t("Loading incidents...") : t("Nothing has been recorded yet.")}
        </p>
      )}
    </SettingsSection>
  );
}
