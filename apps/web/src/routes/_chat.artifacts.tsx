import { createFileRoute } from "@tanstack/react-router";

import { ArtifactsPage } from "../components/artifacts/ArtifactsPage";
import { validateArtifactsSearch } from "../components/artifacts/artifactsSearch";

function ArtifactsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <ArtifactsPage
      selection={
        search.environmentId && search.page
          ? { environmentId: search.environmentId, attachmentId: search.page }
          : null
      }
      onSelectionChange={(selection) =>
        void navigate({
          search: selection
            ? { environmentId: selection.environmentId, page: selection.attachmentId }
            : {},
          replace: true,
          resetScroll: false,
        })
      }
    />
  );
}

export const Route = createFileRoute("/_chat/artifacts")({
  validateSearch: validateArtifactsSearch,
  component: ArtifactsRoute,
});
