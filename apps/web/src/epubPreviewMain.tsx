import { epubPreviewRequest } from "@t3tools/shared/filePreview";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import OfficeViewer from "./components/files/OfficeViewer";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { t } from "./i18n";
import { startLanguage } from "./languageBoot";
import { refreshTheme } from "./hooks/useTheme";

const request = epubPreviewRequest(new URL(location.href));
const root = document.getElementById("t3-epub-preview");
if (root) {
  refreshTheme();
  void startLanguage().then(() =>
    createRoot(root).render(
      <SharedTooltipProvider>
        {request ? (
          <OfficeViewer {...request} kind="epub" />
        ) : (
          <p className="p-4 text-sm">{t("The file is unavailable.")}</p>
        )}
      </SharedTooltipProvider>,
    ),
  );
}
