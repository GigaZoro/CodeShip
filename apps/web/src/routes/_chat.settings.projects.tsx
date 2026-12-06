import { createFileRoute, redirect } from "@tanstack/react-router";

import { legacyProjectsSettingsLocation } from "../components/settings/settingsSearch";

// Project settings and defaults live in sheets on /projects now; old links keep their project.
export const Route = createFileRoute("/_chat/settings/projects")({
  beforeLoad: ({ search, location }) => {
    throw redirect(legacyProjectsSettingsLocation(search.project, location.hash));
  },
});
