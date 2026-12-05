import { createFileRoute } from "@tanstack/react-router";

import { MonitoringPage } from "../components/monitoring/MonitoringPage";
import { parseMonitoringSearch } from "../components/monitoring/monitoringSearch.logic";

export const Route = createFileRoute("/_chat/monitoring")({
  validateSearch: parseMonitoringSearch,
  component: MonitoringPage,
});
