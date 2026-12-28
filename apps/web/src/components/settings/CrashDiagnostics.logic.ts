import type { ServerCrashIncident } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";

import { t, tn } from "~/i18n";

import { formatDateTimeTimestamp } from "../../timestampFormat";
import { formatDiagnosticsDuration } from "./DiagnosticsSettings.logic";

function serverStartTitle(reason: string | undefined) {
  switch (reason) {
    case "crash":
      return t("Server crashed and started again");
    case "host-restart":
      return t("Server stopped when its computer restarted");
    case "update":
      return t("Server restarted for an update");
    case "restart":
      return t("Server restarted");
    case "manual":
      return t("Server was stopped and started again");
    default:
      return t("Server started");
  }
}

/** One sentence saying what happened. */
export function crashIncidentTitle(incident: ServerCrashIncident): string {
  const { type, reason, subject = "", count = 0, durationMs = 0 } = incident;
  switch (type) {
    case "server_start":
      return incident.securityKill === undefined
        ? serverStartTitle(reason)
        : t("Security software stopped the server");
    case "stall":
      return t("Server froze for {duration}", {
        duration: formatDiagnosticsDuration(durationMs),
      });
    case "scope_exit":
      return t("A {kind} process ran out of memory and was stopped", { kind: subject });
    case "ws_disconnect":
      return tn(
        count,
        "{count} client disconnected at once",
        "{count} clients disconnected at once",
      );
    case "service_membership":
      return t("Unexpected processes in the server's service: {names}", { names: subject });
  }
}

/** What is known of how it ended and the memory in use then, or an empty string. */
export function crashIncidentDetail(
  incident: ServerCrashIncident,
  timestampFormat: TimestampFormat,
): string {
  const { signal, exitCode, stalledAtExit, durationMs, anonBytes, fileBytes, slabBytes } = incident;
  const { securityKill } = incident;
  return [
    securityKill === undefined
      ? null
      : t("Stopped by {name} at {time}", {
          name: securityKill.agent,
          time: formatDateTimeTimestamp(securityKill.at, timestampFormat),
        }),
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
