import type { EnvironmentId } from "@t3tools/contracts";

import { t } from "~/i18n";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { RelativeTime } from "../RelativeTime";
import { crashIncidentDetail, crashIncidentTitle } from "./CrashDiagnostics.logic";
import { DiagnosticsRefreshButton } from "./DiagnosticsRefreshButton";
import { SettingsSection } from "./settingsLayout";

const INCIDENT_LIMIT = 5;

/** The newest events that can explain a server crash, hang or dropped connection. */
export function CrashDiagnostics({ environmentId }: { environmentId: EnvironmentId | null }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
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
            const detail = crashIncidentDetail(incident, timestampFormat);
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
